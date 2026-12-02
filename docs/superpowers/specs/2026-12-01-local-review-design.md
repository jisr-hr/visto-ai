# Local review from the command line: design

Status: direction approved by the owner in conversation on 2026-12-01. It builds on `dev` as of `cfc76d3`. The calls marked "the builder's" were not put to him one by one; the design's review (Fable 5.2, 2026-12-01) checked them, and its findings are written in.

## 1. What it is for

Today a review needs the service: a GitHub App, a webhook, a database and somewhere to run it. Someone who only wants to see what the reviewer says about a pull request, or about a branch before they open one, has to set all of that up first. This change adds one command, installed with npm, that runs the same review on the person's own machine and prints it. It is what open-code-review offers with `ocr review --from main`, with the score and the human-review verdict that open-code-review does not have.

## 2. What the owner decided

From the conversation of 2026-12-01:

- **O-LR-1.** Two forms: review one or several pull requests by reference, and review a local branch against another branch ("they branched off dev, done a lot of changes, and want to review them before opening the PR to dev").
- **O-LR-2.** The review stays local: nothing is posted to GitHub.
- **O-LR-3.** The branch form reviews committed changes only; uncommitted changes get a warning.
- **O-LR-4.** Installed and run with npm, with no service set up.
- **O-LR-5.** "We have to include in the CI the build and publish of the npm package."
- **O-LR-6.** It is published to npmjs under the owner's npm organisation `visto-ai`, as the unscoped package `visto-ai` (chosen over `@visto-ai/cli`), so it runs as `npx visto-ai review`.

## 3. Goals, non-goals, anti-goals

- **Goals.** `npx visto-ai review owner/repo#12` and `npx visto-ai review --base dev` print the review the service would post for the same change: the summary, the human-review section with its scores, the findings and the overall line. They use the same engine, contract and score. What a person must set up: a config file naming the model and its key, and for the pull request form a GitHub token.
- **Non-goals.** Posting anything. Uncommitted changes. What needs the service's database or a pull request's history: memory, lessons, scores reused across pull requests, incremental reviews, re-checks and earlier threads, the merge gate, automatic approval and learning. Extension modules and MCP servers. Git services other than github.com in the pull request form. Closed and merged pull requests. JSON output.
- **Anti-goals.** A write of any kind to GitHub. A token or a key in any output. A change to the person's repository: no checkout, fetch, commit or file written, in the work tree or under `.git`. Any change to what the service does.

## 4. The design

### 4.1 The command

```
visto-ai review <pull request>...              # owner/repo#123, or https://github.com/owner/repo/pull/123
visto-ai review --base <ref> [--head <ref>]     # a branch against another, in the current repository
options: --config <file>
```

- One form for each run: references, or `--base`. Both, or neither, is a usage error. `visto-ai`, `visto-ai --help` and `visto-ai review --help` print the usage.
- `--head` is `HEAD` when it is not given (the builder's).
- Several pull requests are reviewed one after another, in the order given. A reference given twice is reviewed once.
- The command reviews what it is asked to: the service's skips (drafts, `ignoredAuthors`, `baseBranches`) do not apply.
- **Exit codes** (the builder's): 0 when every review completed, whatever it found, and when there was nothing to review; 1 when any review failed or any target could not be read (the others still run); 2 for a usage or config error (a bad option, a missing token, no config, a folder that is not a git repository, a ref that is not a commit), before any review starts. The verdict does not set the exit code, so the command is not a gate until someone asks for one.

### 4.2 The config

- The same YAML file format as the service, read by the same loader with the same checks. The command uses only `model`, `scorer`, `limits.inputTokensPerCall`, `limits.batchesPerReview` and `repositories` (each repository's threshold and primary branches). Every other block is checked as usual and has no effect. The loader reads every environment variable the file names, the database's included, so the guide recommends a small file of its own over the service's.
- **Where it is read** (the builder's): `--config <file>`, else `~/.config/visto-ai/config.yml`. When neither is there, the command exits 2 and prints the smallest file that works, with a comment saying to write a model the endpoint serves:

```yaml
model:
  apiKey: { env: OPENROUTER_API_KEY }
  model: vendor/model-a   # a model id your endpoint serves
```

- **The review is built as the eval commands build it** (`prepareRun` in `src/eval/cli.ts`): the model client with its fallbacks, the contract file (the scorer's contract when `scorer` is set), the scorer when the file names one, and the tool choice the file writes. No MCP server is opened: the MCP client is built only by the service's entry, a rule the lint enforces, and the branch form's commits may be anyone's. The service's `src/main.ts` is not touched. The few lines that build these are written once more in the command, as the eval writes its own.
- The trigger the engine and the renderer are given is `automatic`, so the body does not open with "Full review requested".

### 4.3 The pull request form

- Reads GitHub with `GITHUB_TOKEN`, any token GitHub accepts that can read the repository (`GITHUB_TOKEN=$(gh auth token)` works). Without it the command exits 2 before reading anything.
- The pull request is read as the service reads it: title, description, author, branches, head and merge base, then its files and their contents through the reader the service uses (`createGithubReadSource`, which takes a plain token). The service's read of the pull request (`readPullRequest` in `src/forge/github/access.ts`) is made callable with a plain token instead of an app installation: a refactor, the same requests.
- **Open pull requests only.** The service's read finds the merge base only for an open one. A closed or merged one is skipped with `owner/repo#12 is merged: only open pull requests are reviewed` (or `closed`), and the run ends with 1.
- github.com only, as the service.
- `.visto-ai.yml` is read from the repository's default branch, as the service reads it.
- The body's links point to the lines on GitHub, as in a posted review.

### 4.4 The branch form

- Runs in the current directory, which must be inside a git work tree, with the `git` found on `PATH`, run from the repository's top folder. It only reads: it never checks out, fetches or writes, in the work tree or under `.git`.
- **How git is run.** Without a shell, its arguments a list. Every call has `--no-optional-locks` and `-c core.fsmonitor=false`, and the environment `GIT_NO_LAZY_FETCH=1`, `GIT_TERMINAL_PROMPT=0` and `GIT_LITERAL_PATHSPECS=1`, so no call writes the index, runs a monitor, fetches a missing object of a partial clone or reads a path as a pattern. A ref the person gives is checked as a commit with `--end-of-options` before any use, so it cannot be read as an option; paths are passed after `--`.
- **The commits.** The head is the commit `--head` names. The base is the merge base of the `--base` commit and the head, as a pull request's base is. `--base` is used as given: a local `dev` may be behind `origin/dev`, and the guide says to pass `origin/dev` after a fetch. The command does not fetch. When the two have no merge base (unrelated histories, or a shallow clone that does not reach it), the command says so, names the shallow case, and exits 1.
- **The files.** Listed with `git diff -z --name-status -M` between the base and the head. `A`, `M`, `D` and `R` map to added, modified, removed and renamed, and `T` (a type change) reads as modified. `-M` on the command line wins over the person's `diff.renames`, so `C` (a copy) never comes. More than 3,000 files fails the review with `too_many_files`, as the GitHub reader does.
- **Each file's diff** is asked of git on its own, with the options that make it what GitHub shows whatever the person's git settings: `-U3 --inter-hunk-context=0 --no-relative --no-ext-diff --no-textconv --no-color --submodule=short --diff-algorithm=default -M`, and `-c diff.suppressBlankEmpty=false -c core.quotePath=false`. A renamed file is asked with both its old and its new path, else git finds no rename and gives the whole file as added. The patch is git's text from the first `@@` line to the next file's header, and null when there is none (a binary file, a change of mode only). A type change (a file made a symbolic link) has a null patch, since git writes it as a delete and an add; the engine then treats it as it treats a file GitHub sent no patch for. A file's additions and deletions are counted from its patch.
- **A file's contents** are read at a commit by its entry in that commit's tree: no entry is absent (null); an entry that is not a file (a folder, a submodule) is null; a file over 8,000,000 bytes, by the size its entry gives, is null and is never read; any other file is read whole. As in the GitHub reader, a file whose first 8,000 bytes hold a NUL, or longer than 2,000,000 characters, reads as null. Any other failure of git fails the review.
- **The team file.** `.visto-ai.yml` is read at the tip of `--base`, not at the head, so the branch's own change to it cannot lower its floors. That is the service's rule (the default branch's copy), applied to the branch the work will go into. As in the GitHub reader, only a missing file is null: a binary or oversized one is returned as text, cut to 2,000,000 characters, so that the parser refuses it and every file needs a person. One over 8,000,000 bytes, or an entry that is not a file, fails the review, which also leaves every file to a person.
- **What the engine is told** (the builder's):
  - repository: `owner/repo` taken from the `origin` remote's address when it ends in `owner/repo` (with or without `.git`) and both names match the GitHub adapter's name rule (`[A-Za-z0-9_.-]+`); otherwise `local/<folder name>`. The address itself is never printed: it may hold a token. The `repositories` config is matched by this name.
  - base branch: `--base` as a branch name, so that the primary branches choose the effort as the service would. Its full name (`git rev-parse --symbolic-full-name`) decides: `refs/heads/<name>` is `<name>`; `refs/remotes/<remote>/<name>`, for a remote `git remote` lists, is `<name>` (`origin/main` is `main`). Any other ref is used as written.
  - head branch: the head's branch name by the same rule, or its short commit id when the head is not on a branch.
  - title: the head branch, as above.
  - description: the messages of the commits from the base to the head, merges left out, oldest first, cut at 8,000 characters.
  - author: the head commit's author name. Not a draft. The number is 0 and means nothing.
  - The prompt's line `Pull request: #N` reads `Pull request: none yet (a local branch)`. This needs one optional field on the engine's pull request type, `localBranch?: true`; every existing caller leaves it out, so the service's prompt does not change.
- **Uncommitted changes.** When `--head` is `HEAD` and `git status --porcelain` lists anything (untracked files included), a warning on stderr says they are not reviewed; the review goes on.
- **Nothing to review.** When the base and the head have no changed file, the command prints that, asks no model, and the review counts as completed.

### 4.5 What is printed

- **stdout**: for each review, a heading line naming what was reviewed (`# owner/repo#123`, or `# feat/x against dev`), then the review body exactly as the service renders it, with every finding written in the body (as the service writes them when it cannot post inline comments). The body keeps the service's words, such as the note on findings that could not be placed and the cut at GitHub's length limit. In the branch form the body has no links; lines are named by number.
- **stderr** (the builder's): a line as each review starts, with its file count; a line as each batch of the review ends; the uncommitted warning; as each review ends, its cost and the models that answered, or its short code when it failed; and at the end the total cost. The engine's own log lines are not printed.
- **Control characters.** Everything printed, on either stream, has its C0 and C1 control characters removed but the newline and the tab, so text from a model, a commit or a file name cannot drive the terminal.
- Nothing is written anywhere else, and nothing is kept between runs.

### 4.6 The package

- The unscoped npm package `visto-ai` (O-LR-6; the name is free on the registry as of 2026-12-01), with one command, `visto-ai`: a `bin` entry, and a `#!/usr/bin/env node` line at the top of `src/cli/main.ts`.
- **Compiled.** Node refuses to strip types from `.ts` files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, checked on Node 26.12), so the package ships JavaScript. `tsc` compiles the files the command imports (from `src/cli/main.ts`), rewriting the `.ts` import extensions, with `rootDir` `src` and `outDir` `dist`, so `dist/cli/main.js` sits as deep as `src/cli/main.ts` and reads `../../contract/` alike. `npm run build` makes `dist/`, and `npm pack` runs it first. Node 26 or later, as today.
- **What it holds.** A `files` list: `dist/` and `contract/*.md` (npm adds the README, the licence and `package.json`). `dist/` is added to `.gitignore`, to the lint's ignores and to `.dockerignore`.
- **From a checkout**, `node src/cli/main.ts review --base dev` works with no build, as every other script here does.
- `private: true` is removed so that the package can be packed and published, and `repository` names `git+https://github.com/visto-ai/visto-ai.git` (npm checks it against the repository that publishes).
- **CI builds it** (O-LR-5): the check on every pull request builds the package, runs the built command once and lists what `npm pack` would hold, so a broken build fails the check.
- **Each release publishes it** (O-LR-5): a job `npm` in the release workflow, after the `tag` job, checks out the release's tag (its `package.json` holds the new version), installs, and runs `npm publish --access public`, which builds first. It authenticates with npm's trusted publishing (the builder's): GitHub's OIDC token, with `id-token: write` on that job only, and no npm token stored anywhere; npm adds a provenance statement on its own. The image and the GitHub release do not wait on it, so an npm failure does not hold them; it shows as a failed job of the release run.
- **The owner's one-time setup**, before the first release that carries this change. npm lets a trusted publisher be set only on a package that exists, and one that has not published within 2 days of being made expires:
  1. Signed in to npm as a member of the organisation `visto-ai`, with two-factor sign-in.
  2. The first version published by hand from a checkout of `dev` once this change is merged there, before the release that brings it to `main`: `npm publish --access public`. (`main` has no publishable package until that release, and `dev` carries the last release's version, so the release then publishes the next one.) An unscoped package belongs to the account that first publishes it, so the package is then given to the organisation from its settings on npmjs.com, so that it is listed under the organisation's packages (O-LR-6).
  3. On the package's settings on npmjs.com, a trusted publisher: GitHub Actions, organisation `visto-ai`, repository `visto-ai`, workflow `release.yml`, no environment, with direct `npm publish` allowed (npm allows only `npm stage publish` unless this is ticked).
  4. A release within 2 days of step 3.

### 4.7 Where the code goes (the builder's)

- `src/cli/main.ts`, new: the arguments, the config, building the review, the output. A lint block of its own lets it import the GitHub adapter, as the eval's command line may, and keeps out the MCP part, the database, the service's entry and the Postgres clients; the folder is added to the general block's `ignores`, since flat config does not merge a rule's options.
- `src/forge/git/local-source.ts`, new: the branch form's reader of files and contents, and the pull request it describes. It is the only place `git` is run.
- `src/forge/github/access.ts`: the pull request read made callable with a plain token.
- `src/forge/types.ts` and `src/engine/context/prompt.ts`: the optional field and its line.
- `package.json`, a build config for `tsc`, `.gitignore`, `.dockerignore`, `eslint.config.js`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`.
- `docs/guide/local-review.md`, new, linked from the README and the guide's sidebar.

## 5. Security and privacy

- The code under review goes to the model endpoint the config names, as with the service. Files that look like secrets are skipped by the engine, as today.
- The GitHub token and the model key are read from the environment only, and never printed; errors are short codes. The `origin` address is never printed.
- Git is run as section 4.4 says, so the repository's own settings cannot run a program, write a file or change the diff the engine reads.
- The title, the description and the commit messages are untrusted text, handled by the engine as the pull request's are today; everything printed is cleaned of control characters (4.5).

## 6. Tests

- The branch reader against git repositories each test makes in a temporary folder (git is local; no network): added, changed, removed, renamed, renamed-and-edited (its patch holds only the edit), type-changed and binary files; a blank context line under `diff.suppressBlankEmpty=true` and a `diff.context` setting in the repository's config, both without effect on the patch; a path with characters outside ASCII; a run from a subfolder; the team file read at the base's tip, and an oversized one returned as text; an empty range; unrelated histories; uncommitted changes, with `.git/index` unchanged after the run; a ref that is not a commit, and one that starts with `-`; a folder that is not a repository.
- The command: its arguments, where the config is read, the exit codes, what is printed and the removal of control characters, with the model and GitHub stubbed at `fetch`, as every test here.
- The prompt's line with and without the new field.
- In CI, the build and one run of the built command.

## 7. Left out

Each could be a later change if asked: JSON output, uncommitted changes, closed and merged pull requests, posting a review, an exit code by verdict, extension modules and MCP servers, other git services. The npm account, the first publish and the trusted publisher are the owner's (4.6).
