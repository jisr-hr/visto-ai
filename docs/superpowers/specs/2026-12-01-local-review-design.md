# Local review from the command line: design

Status: direction approved by the owner in conversation on 2026-12-01. It builds on `dev` as of `cfc76d3`. The calls marked "the builder's" were not put to him one by one; the design's review checks them.

## 1. What it is for

Today a review needs the service: a GitHub App, a webhook, a database and somewhere to run it. Someone who only wants to see what the reviewer says about a pull request, or about a branch before they open one, has to set all of that up first. This change adds one command, installed with npm, that runs the same review on the person's own machine and prints it. It is what open-code-review offers with `ocr review --from main`, with the score and the human-review verdict that open-code-review does not have.

## 2. What the owner decided

From the conversation of 2026-12-01:

- **O-LR-1.** Two forms: review one or several pull requests by reference, and review a local branch against another branch ("they branched off dev, done a lot of changes, and want to review them before opening the PR to dev").
- **O-LR-2.** The review stays local: nothing is posted to GitHub.
- **O-LR-3.** The branch form reviews committed changes only; uncommitted changes get a warning.
- **O-LR-4.** Installed and run with npm, with no service set up.

## 3. Goals, non-goals, anti-goals

- **Goals.** `npx visto-ai review owner/repo#12` and `npx visto-ai review --base dev` print the review the service would post for the same change: the summary, the human-review section with its scores, the findings and the overall line. They use the same engine, contract and score. What a person must set up: a config file naming the model and its key, and for the pull request form a GitHub token.
- **Non-goals.** Posting anything. Uncommitted changes. What needs the service's database or a pull request's history: memory, lessons, scores reused across pull requests, incremental reviews, re-checks and earlier threads, the merge gate, automatic approval and learning. Extension modules. Git services other than github.com in the pull request form. JSON output. Publishing the package to the npm registry (the owner's step, section 4.6).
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
- **Exit codes** (the builder's): 0 when every review completed, whatever it found; 1 when any review failed or any target could not be read (the others still run); 2 for a usage or config error, before any review starts. The verdict does not set the exit code, so the command is not a gate until someone asks for one.

### 4.2 The config

- The same YAML file format as the service, read by the same loader with the same checks. The command uses only `model`, `scorer`, `limits.inputTokensPerCall`, `limits.batchesPerReview`, `repositories` (each repository's threshold and primary branches) and `mcpServers`. Every other block is checked as usual and has no effect. The loader reads every environment variable the file names, the database's included, so the guide recommends a small file of its own over the service's.
- **Where it is read** (the builder's): `--config <file>`; else `$XDG_CONFIG_HOME/visto-ai/config.yml` when `XDG_CONFIG_HOME` is set; else `~/.config/visto-ai/config.yml`. When no file is there, the command exits 2 and prints the smallest file that works:

```yaml
model:
  apiKey: { env: OPENROUTER_API_KEY }
  model: vendor/model-a
```

- The review is built as the service builds it: the same model client with its fallbacks, the same contract file (the scorer's contract when `scorer` is set), the scorer and the MCP servers when the file names them. To keep the two identical, the service's `engineBase` moves out of `src/main.ts` into a module both use (a move, no change of behaviour).

### 4.3 The pull request form

- Reads GitHub with `GITHUB_TOKEN`, any token GitHub accepts that can read the repository (`GITHUB_TOKEN=$(gh auth token)` works). Without it the command exits 2 before reading anything.
- The pull request is read as the service reads it: title, description, author, branches, head and merge base, then its files and their contents through the reader the service uses. The service's read is made callable with a plain token instead of an app installation (a refactor, same requests).
- Only open pull requests (the builder's): the service's read finds the merge base only for an open one. A closed or merged one is reported as not open and skipped.
- github.com only, as the service.
- `.visto-ai.yml` is read from the repository's default branch, as the service reads it.
- The body's links point to the lines on GitHub, as in a posted review.

### 4.4 The branch form

- Runs in the current directory, which must be inside a git work tree, with the `git` found on `PATH`. It only reads: it never checks out, fetches or writes.
- **The commits.** The head is the commit `--head` names. The base is the merge base of the `--base` commit and the head, as a pull request's base is. `--base` is used as given: a local `dev` may be behind `origin/dev`, and the guide says to pass `origin/dev` after a fetch. The command does not fetch (the builder's).
- **The files.** The files changed between the base and the head, with renames found as git finds them by default. Each file's diff has three lines of context, as GitHub's does. A binary file has no diff. A file's contents are read at each commit, with the GitHub reader's limits: a binary file, or one over 2,000,000 characters, reads as absent. A submodule entry has no contents.
- **The team file.** `.visto-ai.yml` is read at the tip of `--base`, not at the head, so the branch's own change to it cannot lower its floors. That is the service's rule (the default branch's copy), applied to the branch the work will go into.
- **What the engine is told** (the builder's):
  - repository: `owner/repo` taken from the `origin` remote's address when it ends in `owner/repo` (with or without `.git`); otherwise `local/<folder name>`. The `repositories` config is matched by this name.
  - title: the head's branch name, or its short commit id when the head is not on a branch.
  - description: the full messages of the commits from the base to the head, oldest first, cut at 65,536 characters (GitHub's limit for a pull request's description).
  - author: the head commit's author name. Not a draft.
  - The prompt's line `Pull request: #N` reads `Pull request: none yet (a local branch)`. This needs one optional field on the engine's pull request type; every existing caller leaves it out, so the service's prompt does not change.
- **Uncommitted changes.** When `--head` is `HEAD` and the work tree differs from it (untracked files included), a warning on stderr says they are not reviewed; the review goes on.
- **Nothing to review.** When the base and the head have no changed file, the command prints that, asks no model and exits 0.

### 4.5 What is printed

- **stdout**: for each review, a heading line naming what was reviewed (`# owner/repo#123`, or `# feat/x against dev`), then the review body exactly as the service renders it, with every finding written in the body (as the service writes them when it cannot post inline comments). In the branch form the body has no links; lines are named by number.
- **stderr** (the builder's): a line as each review starts, with its file count; a line as each batch of the review ends; the uncommitted warning; a failed review's short code; and at the end each review's cost and the models that answered, then the total. The engine's own log lines are not printed.
- Nothing is written anywhere else, and nothing is kept between runs.

### 4.6 The package

- The npm package `visto-ai` (the name is free on the registry as of 2026-12-01), with one command, `visto-ai`.
- **Compiled.** Node refuses to strip types from `.ts` files under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, checked on Node 26.12), so the package ships JavaScript: `tsc` compiles the files the command imports, rewriting the `.ts` import extensions, into `dist/`, and `contract/*.md` is copied beside them. `npm run build` makes `dist/`, and `npm pack` runs it first. Node 26 or later, as today.
- **From a checkout**, `node src/cli/main.ts review --base dev` works with no build, as every other script here does.
- `private: true` is removed so that the package can be packed and published. Publishing it (an npm account, then `npm publish` by hand or a step in the release workflow with a token) is the owner's, and not part of this change.
- CI builds the package and runs the built command once, so a broken build fails the check.

### 4.7 Where the code goes (the builder's)

- `src/cli/main.ts`, new: the arguments, the config, building the review, the output.
- `src/forge/git/local-source.ts`, new: the branch form's reader of files and contents, and the pull request it describes.
- `src/forge/github/access.ts`: the pull request read made callable with a plain token.
- `src/forge/types.ts` and `src/engine/context/prompt.ts`: the optional field and its line.
- `src/main.ts`: `engineBase` moved to its own module.
- `docs/guide/local-review.md`, new, linked from the README and the guide's sidebar.

## 5. Security and privacy

- The code under review goes to the model endpoint the config names, as with the service. Files that look like secrets are skipped by the engine, as today.
- The GitHub token and the model key are read from the environment only, and never printed; errors are short codes.
- `git` is run without a shell, its arguments a list. A ref the person gives is checked as a commit with `--end-of-options` before any use, so a ref cannot be read as an option; paths from git's own output are passed after `--`. Every diff is asked with `--no-ext-diff --no-textconv --no-color`, so the repository's own diff settings cannot run a program or change the text.
- The title, the description and the commit messages are untrusted text, handled by the engine as the pull request's are today.

## 6. Tests

- The branch reader against git repositories each test makes in a temporary folder (git is local; no network): added, changed, removed, renamed and binary files; the team file read at the base's tip; an empty range; uncommitted changes; a ref that is not a commit; a folder that is not a repository.
- The command: its arguments, where the config is read, the exit codes and what is printed, with the model and GitHub stubbed at `fetch`, as every test here.
- The prompt's line with and without the new field.
- In CI, the build and one run of the built command.

## 7. Left out

Each could be a later change if asked: JSON output, uncommitted changes, posting a review, an exit code by verdict, extension modules, other git services. Publishing to npm is the owner's step.
