# Local Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `visto-ai review` command, installed with npm, that runs the engine on the person's own machine for open pull requests (read from GitHub with a token) or for a local branch against another (read from local git), and prints the review; nothing is posted and no service is needed.

**Architecture:** A new command line (`src/cli/main.ts`) builds the review as the eval commands do (model client, contract, scorer, tool choice; no MCP servers), feeds the engine's `review()` a `Source`, and prints `renderReview`'s body. The pull request form reuses the GitHub reader and the service's pull request read, made callable with a plain token. The branch form gets a new read-only git reader (`src/forge/git/local-source.ts`). The package ships JavaScript compiled by `tsc`.

**Tech Stack:** TypeScript on Node 26, `node:test`, `git` through `node:child_process` `execFile`, `tsc` with `rewriteRelativeImportExtensions`.

**Spec:** `docs/superpowers/specs/2026-12-01-local-review-design.md` (read it first; section numbers below are its own).

## Global Constraints

- Node 26 or later. No new dependency, runtime or dev.
- `npm test`, `npm run typecheck` and `npm run lint` pass before each commit; one file runs with `node --import ./test/setup.ts --test <file>`.
- Every literal in a test is invented: owner `acme`, repository `shop`, models `vendor/model-a`, tokens like `tok-plain`. No real model id, token or repository.
- Tests stub GitHub and the model at `fetch` (the test setup blocks the network). Git runs only in folders a test makes under `os.tmpdir()` and removes.
- No change to what the service does: `src/main.ts`, `src/service.ts`, `src/shell/**` and `src/engine/review.ts` are not edited.
- Strings printed to a person are the ones this plan gives, word for word.
- Commits follow conventional commits (`feat(cli): ...`, `test: ...`, `docs: ...`) and end with the co-author line your own session's attribution gives.
- A control character in a test is written by its escape in your own code; this plan names such characters by code point only.

## Review Focus

- **The person's git settings.** A repository whose own config sets `diff.suppressBlankEmpty`, `diff.context`, `diff.noprefix`, `diff.external` or `color.ui=always` still gives the patch git's defaults give, and no external program runs. Pinned in Task 3.
- **A run from a subfolder.** Running in `repo/src/` lists the same files with paths from the top, and reads the same contents. Pinned in Task 4.
- **`--base origin/main`.** With `primaryBranches: [main]`, the engine is told base branch `main`, so the effort is the service's. Pinned in Task 4 (base branch) and Task 6 (the input given to `review`).
- **Text that drives a terminal.** An overview, a file name or a commit message holding ESC (U+001B), CSI (U+009B) or BEL (U+0007) is printed without them, on stdout and on stderr. Pinned in Task 5 (`cleanText`) and Task 6 (end to end).
- **One bad target among several.** With three pull requests where the second is not found, the first and third are reviewed and printed, and the run ends with 1. Pinned in Task 6.

---

### Task 1: the prompt line for a local branch

**Files:**
- Modify: `src/forge/types.ts` (`PullRequestInfo`)
- Modify: `src/engine/context/prompt.ts` (`pullRequestHeader`)
- Test: `src/engine/context/prompt.test.ts`

**Interfaces:**
- Produces: `PullRequestInfo.localBranch?: true` — a local branch with no pull request yet; `ref.number` is then 0 and means nothing.

- [ ] **Step 1: Failing tests** in `prompt.test.ts`:
  - `the header of a local branch says there is no pull request yet`: `pullRequestHeader({ ...pr, localBranch: true }, 3, 'tok').split('\n')[1]` equals `'Pull request: none yet (a local branch)'`.
  - The existing `the header lists its lines in order` test stays as it is (`'Pull request: #7'`).
- [ ] **Step 2:** Run `node --import ./test/setup.ts --test src/engine/context/prompt.test.ts`; the new test fails.
- [ ] **Step 3:** Add the optional field with a one-line comment, and choose the line in `pullRequestHeader` by `pr.localBranch === true`.
- [ ] **Step 4:** Run the file again; all pass. Run `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(engine): say when the change is a local branch with no pull request`.

### Task 2: the pull request read with a plain token

**Files:**
- Modify: `src/forge/github/access.ts`
- Test: `src/forge/github/access.test.ts`

**Interfaces:**
- Produces: `export function createGithubPullRequestReader(opts: { token: string; fetch: typeof fetch; apiBase?: string }): (ref: PullRequestRef) => Promise<LivePullRequest | null>` — the body of today's `readPullRequest`, unchanged (same requests, same errors, merge base for an open pull request only).
- `createGithubAccess(...).readPullRequest(ref, installation)` becomes: get the installation token, then call the reader made with it.

- [ ] **Step 1: Failing test** in `access.test.ts`: `a pull request is read with a plain token`: a reader made with `token: 'tok-plain'` and the file's `github` routes stub (`PULL_PATH`, `COMPARE_PATH`) answers the same `{ info, state: 'open' }` as the first test, and every request's `authorization` is `Bearer tok-plain`. Build the stub with the existing `json` and route table; add a small variant of `github()` that returns the reader instead of the access.
- [ ] **Step 2:** Run the file; the new test fails (no such export).
- [ ] **Step 3:** Move the read into the new function; `createGithubAccess` calls it.
- [ ] **Step 4:** Run the file; every test passes, the old ones unchanged.
- [ ] **Step 5:** Commit `refactor(github): make the pull request read callable with a plain token`.

### Task 3: the git runner and the local source

**Files:**
- Create: `src/forge/git/local-source.ts`
- Create: `src/forge/git/testing.ts` (test helper, imported only by tests)
- Test: `src/forge/git/local-source.test.ts`

**Interfaces:**
- Produces, in `local-source.ts`:
  - `export class LocalGitError extends Error {}` — its message is a short code.
  - `export type Git = (args: string[], options?: { maxBytes?: number; okCodes?: number[] }) => Promise<{ code: number; stdout: Buffer }>` — runs `git --no-optional-locks -c core.fsmonitor=false <args>` with `execFile` (no shell) in the folder it was made for. Its environment is the given one plus `GIT_NO_LAZY_FETCH=1`, `GIT_TERMINAL_PROMPT=0` and `GIT_LITERAL_PATHSPECS=1`. An exit code outside `okCodes` (default `[0]`) rejects with `LocalGitError('git_failed')`, output over `maxBytes` (default 64 MiB) with `LocalGitError('git_output_too_large')`, and a `git` that cannot be started with `LocalGitError('git_not_found')`. Stderr is never put in an error.
  - `export function createGit(folder: string, env: NodeJS.ProcessEnv): Git`
  - `export function createLocalSource(git: Git, teamCommit: string): Source` — `teamCommit` is the full id of the `--base` tip.
- Produces, in `testing.ts`: `export function makeRepo(): { dir: string; env: NodeJS.ProcessEnv; git(...args: string[]): string; write(path: string, content: string | Buffer): void; commit(message: string): string; done(): void }` — `git init -b main` in a new temporary folder. `env` is `{ PATH: process.env.PATH, HOME: <the temporary folder>, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }` plus an invented author and committer (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`); every fixture call runs with it, so a person's own settings (signing, hooks) never touch the fixtures, and tests pass the same `env` to `createGit`, `openLocalBranch` and the command's `io.env`. `commit` stages everything and returns the full commit id.

What the source does (spec 4.4):
- `listFiles(pr)`: `git diff -z --name-status -M <pr.baseSha> <pr.headSha>` (entries are NUL-separated: `<status>`, `<path>`, and for `R<score>` the old path then the new); statuses `A`, `M`, `D`, `R<score>`, `T` map to added, modified, removed, renamed (with `previousPath`), modified. More than 3,000 entries rejects with `Error('too_many_files')` before any diff. Then, for each file but a `T` one, its patch from `git -c diff.suppressBlankEmpty=false -c core.quotePath=false diff -U3 --inter-hunk-context=0 --no-relative --no-ext-diff --no-textconv --no-color --submodule=short --diff-algorithm=default -M <base> <head> -- <paths>`, with `<paths>` the old and the new path for a renamed file and the one path otherwise. The patch is the text from the first line that starts with `@@` up to the next line that starts with `diff --git ` or the end, without the final newline; `null` when there is no `@@` line. A `T` file's patch is `null`: git writes a type change as a delete and an add, and the engine makes the patch from the two contents, as it does for a file GitHub sent no patch for. `additions` and `deletions` count the patch's lines that start with `+` and with `-`.
- `getFileContent(pr, path, sha)`: refuses a path with an empty, `.` or `..` segment (`LocalGitError('bad_path')`). Reads the entry with `git ls-tree -l -z --full-tree <sha> -- <path>` (`<mode> <type> <object id> <padded size>`, a tab, the path): no entry is `null`; a type other than `blob` is `null`; a size over 8,000,000 bytes is `null` with no read; else `git cat-file blob <object id>`. A symbolic link is a blob, so it reads as its target's path, as git stores it. A NUL in the first 8,000 bytes is `null`; the text (UTF-8) over 2,000,000 characters is `null`.
- `getDefaultBranchFile(pr, path)`: the same read at `teamCommit`, but only a missing entry is `null`: a binary file is decoded as text whatever its bytes, and any text is cut to 2,000,000 characters (without splitting a surrogate pair); an entry that is not a blob, or a file over 8,000,000 bytes, rejects with `LocalGitError('team_file_unreadable')`.

- [ ] **Step 0: git in CI.** `.github/workflows/ci.yml` runs in `node:26-bookworm-slim`, which has no `git`: add `- run: apt-get update && apt-get install -y --no-install-recommends git` as the first step after the checkout, before `npm ci`.
- [ ] **Step 1: Failing tests** in `local-source.test.ts`, each on a `makeRepo()` with a base commit and a head commit, `createGit(repo.dir, repo.env)` and `createLocalSource(git, baseId)`:
  - `lists added, modified, removed and renamed files with their patches`: statuses, `previousPath` of the rename, and an added file's patch starts with `@@ -0,0 +1,`.
  - `a renamed and edited file's patch holds only the edit`: a 30-line file renamed with one line changed gives a patch with exactly one `-` and one `+` line.
  - `a type change reads as modified, with no patch`: a file replaced by a symbolic link has status `modified` and `patch` `null`; `getFileContent` at the head gives the link's target path.
  - `a patch never holds a second file's header`: for every file of the tests above, no patch line starts with `diff --git `, `--- ` or `+++ `.
  - `a binary file has no patch`: `patch` is `null`, additions and deletions 0.
  - `the repository's own diff settings change nothing`: the same change read once in a plain repository and once after `git config diff.suppressBlankEmpty true`, `diff.context 10`, `diff.noprefix true`, `color.ui always` and `diff.external <a script in the temp folder that writes a marker file>`; the two `listFiles` results are equal, a blank context line is a single space, and the marker file does not exist.
  - `a path outside ASCII is listed as it is`: a file under a folder whose name holds an accented letter is listed by its real name, not quoted.
  - `more than 3,000 files is too_many_files`: 3,001 one-line files added in one commit; `listFiles` rejects with message `too_many_files`.
  - `contents`: a missing path is `null`; a folder is `null`; a file with a NUL in its first bytes is `null`; a file of 2,000,001 ASCII characters is `null`; a normal file is its text at the given commit (changed between base and head: each read gives its own commit's text); a path `a/../b` rejects `bad_path`.
  - `the team file is read at the base, not the head`: `.visto-ai.yml` is `always: [a]` at the base and changed at the head; `getDefaultBranchFile(pr, '.visto-ai.yml')` gives the base's text. Absent: `null`. A binary one is returned as text (not `null`). One of 2,000,001 characters is returned cut to 2,000,000. A folder named `.visto-ai.yml` rejects `team_file_unreadable`.
- [ ] **Step 2:** Run the file; every test fails.
- [ ] **Step 3:** Implement `createGit`, `createLocalSource` and `makeRepo` as above.
- [ ] **Step 4:** Run the file; all pass. Run `npm run typecheck` and `npm run lint`.
- [ ] **Step 5:** Commit `feat(git): a read-only source of a local branch's changes`.

### Task 4: the local branch

**Files:**
- Modify: `src/forge/git/local-source.ts`
- Test: `src/forge/git/local-branch.test.ts`

**Interfaces:**
- Consumes: `createGit`, `createLocalSource`, `LocalGitError` (Task 3); `PullRequestInfo.localBranch` (Task 1).
- Produces:
  - `export interface LocalBranch { info: PullRequestInfo; source: Source; uncommitted: boolean | null }` — `uncommitted` is `null` when `head` is not `HEAD`.
  - `export async function openLocalBranch(opts: { cwd: string; base: string; head: string; env: NodeJS.ProcessEnv }): Promise<LocalBranch>`; rejects with `LocalGitError` codes `not_a_repository`, `bad_base`, `bad_head`, `no_merge_base`, or Task 3's.

What it does (spec 4.4):
- The top folder from `git rev-parse --show-toplevel` run in `cwd` (a failure is `not_a_repository`); every later call runs there.
- Each ref is checked with `git rev-parse --verify --quiet --end-of-options <ref>^{commit}` (exit 1 is `bad_base` or `bad_head`). The base is `git merge-base <base id> <head id>`; exit 1 is `no_merge_base`.
- Branch names: `git rev-parse --verify --symbolic-full-name --end-of-options <ref>` (without `--verify` git also prints `--end-of-options` as a line). `refs/heads/<n>` gives `<n>`; `refs/remotes/<r>/<n>`, with `<r>` one of `git remote`'s lines (the longest that matches, since a remote's name may hold `/`), gives `<n>`. Anything else (a commit id prints nothing, a tag `refs/tags/...`, a detached head `HEAD`): the base is the ref as written, and the head is `git rev-parse --short <head id>`.
- Repository: `git config --get remote.origin.url` (exit 1 is no origin). Only the address's path counts: after `://` and the host for a URL, after the first `:` for the `user@host:path` form. With a trailing `/` and `.git` taken off, the path's last two segments are owner and repo when the path has at least two and both match `^[A-Za-z0-9_.-]+$`; otherwise owner `local` and repo the top folder's name. The address is never kept or printed.
- Description: `git log -z --no-merges --reverse --format=%B <merge base>..<head id>`, each message trimmed, joined by a blank line, cut to 8,000 characters (without splitting a surrogate pair).
- Author: `git log -1 --format=%an <head id>`, trimmed.
- `info`: `{ ref: { service: 'github', owner, repo, number: 0 }, title: headBranch, description, author, baseBranch, headBranch, baseSha: <merge base>, headSha: <head id>, draft: false, localBranch: true }`.
- Uncommitted, when `head` is exactly `HEAD`: `git status --porcelain -z --untracked-files=normal` prints anything.
- `source`: `createLocalSource(git, <base id>)`.

- [ ] **Step 1: Failing tests** in `local-branch.test.ts` (each with `makeRepo()`; `main` gets one commit, branch `feat/x` two, then `main` one more so the merge base differs from `main`'s tip):
  - `describes the branch against its base`: `baseSha` is the merge base, `headSha` the branch tip, `baseBranch` `main`, `headBranch` and `title` `feat/x`, `localBranch` true, `number` 0, `draft` false, `author` the fixture's author name, `description` the two messages oldest first with a blank line between.
  - `a merge commit's message is left out, and a long description is cut at 8,000 characters`.
  - `a remote branch reads as its branch name`: after `git remote add origin https://github.com/acme/shop.git` and `git update-ref refs/remotes/origin/main <main id>`, `base: 'origin/main'` gives `baseBranch` `main`, and owner/repo `acme`/`shop`.
  - `the repository is read from origin's address`: `git@github.com:acme/shop.git` gives `acme`/`shop`; an address with a user and password before the host (invented) gives `acme`/`shop`, and the password appears nowhere in `info`; `https://github.com/shop.git` (one path segment) gives `local` and the folder's name; no origin gives `local` and the folder's name.
  - `a commit id or a tag as base is used as written`; `a detached head is named by its short id`.
  - `a run from a subfolder gives the same result as from the top`.
  - `uncommitted changes`: clean is `false`; a changed tracked file is `true`; an untracked file is `true`; `head: 'feat/x'` gives `null`; the bytes of `.git/index` are the same before and after `openLocalBranch`.
  - `errors`: a temporary folder that is no repository rejects `not_a_repository`; `base: 'nope'` rejects `bad_base`; `base: '--output=out.txt'` rejects `bad_base` and no `out.txt` exists afterwards; `head: 'nope'` rejects `bad_head`; a branch made with `git checkout --orphan` and its own commit, against `main`, rejects `no_merge_base`.
- [ ] **Step 2:** Run the file; every test fails.
- [ ] **Step 3:** Implement `openLocalBranch`.
- [ ] **Step 4:** Run the file and Task 3's; all pass. Typecheck and lint.
- [ ] **Step 5:** Commit `feat(git): describe a local branch as the engine's pull request`.

### Task 5: the command's arguments, config and refusals

**Files:**
- Create: `src/cli/main.ts`
- Modify: `eslint.config.js`, `test/boundaries.test.ts`
- Test: `src/cli/main.test.ts`

**Interfaces:**
- Consumes: `openLocalBranch`, `LocalGitError` (Task 4); `loadConfig`, `ConfigError` (`src/config/load.ts`).
- Produces, in `src/cli/main.ts` (first line `#!/usr/bin/env node`):
  - `export const USAGE: string` — the usage text below.
  - `export class UsageError extends Error {}`
  - `export type Command = { kind: 'help' } | { kind: 'pulls'; refs: PullRequestRef[]; config: string | null } | { kind: 'branch'; base: string; head: string; config: string | null }`
  - `export function parseCommand(argv: string[]): Command` — throws `UsageError` with a one-line message.
  - `export function parsePullRequestRef(text: string): PullRequestRef | null`
  - `export function cleanText(text: string): string` — removes U+0000 to U+001F except LF (U+000A) and TAB (U+0009), U+007F, and U+0080 to U+009F.
  - `export function configPathOf(given: string | null, home: string): string` — `given`, else `<home>/.config/visto-ai/config.yml`.
  - `export interface CliIo { env: Record<string, string | undefined>; cwd: string; home: string; fetch: typeof fetch; sleep: (ms: number) => Promise<void>; clock: () => Date; out: (text: string) => void; err: (text: string) => void }` — `sleep` is what the model client waits with between tries; tests pass one that resolves at once.
  - `export async function main(argv: string[], io: CliIo): Promise<number>` — every text it gives `out` and `err` goes through `cleanText`. At the end of the file: `if (import.meta.main) process.exitCode = await main(process.argv.slice(2), { env: process.env, cwd: process.cwd(), home: os.homedir(), fetch: globalThis.fetch, sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }), clock: () => new Date(), out: (t) => { process.stdout.write(t); }, err: (t) => { process.stderr.write(t); } });`

The rules (spec 4.1–4.3):
- `parseCommand`: `[]`, `['--help']`, `['-h']`, `['review', '--help']` and `['review', '-h']` are help. The first word must be `review`, else `unknown command: <word>`. Options `--config <file>`, `--base <ref>`, `--head <ref>`; a missing value is `--<name> needs a value`; another `--` word is `unknown option: <word>`. Other words are pull requests: one that does not parse is `not a pull request: <word>`. Pull requests and `--base` together is `give pull requests or --base, not both`; `--head` without `--base` is `--head needs --base`; neither is `give pull requests or --base`. A pull request given twice (owner and repo compared without case) is kept once, in first order. `head` is `HEAD` when not given.
- `parsePullRequestRef`: `<owner>/<repo>#<n>`, or `https://github.com/<owner>/<repo>/pull/<n>` optionally followed by `/`, `?` or `#` and anything; owner and repo match `^[A-Za-z0-9_.-]+$`; `n` is 1 to 10 digits without a leading 0. Anything else is `null`.
- `main`, in this order; each refusal prints its text to `err` and returns 2:
  - help prints `USAGE` to `out` and returns 0; a `UsageError` prints its message, a blank line, then `USAGE`, to `err`.
  - The config path: `--config`, else the default. Not there: `No config file at <path>. Write one, or pass --config <file>. The smallest that works:` then a blank line and the three-line example of spec 4.2 (with its comment). Unreadable: `Cannot read the config file <path>.` A `ConfigError`: one line `config: <issue>` for each issue.
  - The pull request form without `GITHUB_TOKEN` (or empty): `GITHUB_TOKEN is not set. Set it to a token that can read the repository, for example GITHUB_TOKEN=$(gh auth token).`
  - The branch form's `openLocalBranch` rejections: `not_a_repository` → `<cwd> is not inside a git repository.`; `bad_base` → `--base <ref> is not a commit.`; `bad_head` → `--head <ref> is not a commit.`; `git_not_found` → `git was not found on PATH.` (The rest belong to Task 6.)
  - In this task, after these checks, `main` returns 0 without reviewing; Task 6 adds the reviews.

```
Usage:
  visto-ai review <pull request>...            Review open pull requests: owner/repo#123, or a pull request's URL.
  visto-ai review --base <ref> [--head <ref>]  Review a branch's commits against another branch, in this repository.

Options:
  --config <file>  The config file (default: ~/.config/visto-ai/config.yml).
  --head <ref>     The commit to review (default: HEAD).

The pull request form reads GitHub with GITHUB_TOKEN. Nothing is posted.
```

- Lint (`eslint.config.js`): add `'src/cli/**'` to the general block's `ignores`, and a block for `src/cli/**/*.ts` with `no-restricted-imports` patterns `['**/mcp/**', '**/db/**', '**/shell/**', '../main.ts', '../service.ts']` and paths the Postgres clients. Add `'dist/'` to the top `ignores`.

- [ ] **Step 1: Failing tests** in `src/cli/main.test.ts` (an `io()` helper with a temporary `home`, `env` holding at least `PATH` (a `makeRepo()`'s `env` in the branch tests), `out` and `err` collecting text, a `sleep` that resolves at once, and a `fetch` that rejects):
  - `parseCommand`: each rule above, one assertion each (help forms, `review` alone, both forms, `--head` alone, missing value, unknown option, unknown command, a bad pull request, the default head, a pull request twice in two spellings kept once).
  - `parsePullRequestRef`: `acme/shop#7`; the URL plain, with `/files`, with `?w=1` and with `#top`; `null` for `acme/shop#0`, `acme/shop#07`, `acme#7`, `http://github.com/acme/shop/pull/7` and `https://example.com/acme/shop/pull/7`.
  - `cleanText`: ESC, CSI, BEL, CR and U+007F are removed; LF, TAB, letters outside ASCII and an emoji stay.
  - `main` refusals: help returns 0 with `USAGE` on `out`; no config at the default path returns 2 and `err` holds the example's `apiKey` line; `--config` naming a missing file returns 2; a config whose `model.apiKey` names an unset variable returns 2 with a `config:` line; the pull request form without `GITHUB_TOKEN` returns 2 and no request is made; the branch form in a temporary folder that is not a repository returns 2 with `is not inside a git repository.`; `--base nope` in a `makeRepo()` returns 2 with `--base nope is not a commit.`
  - In `test/boundaries.test.ts`: `the command line may import the GitHub adapter, and not the MCP part, the database or the service entry`.
- [ ] **Step 2:** Run the files; they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the files; all pass. Typecheck and lint.
- [ ] **Step 5:** Commit `feat(cli): the visto-ai review command's arguments and refusals`.

### Task 6: running the reviews and printing them

**Files:**
- Modify: `src/cli/main.ts`
- Test: `src/cli/main.test.ts`

**Interfaces:**
- Consumes: `createGithubPullRequestReader` (Task 2), `createGithubReadSource`, `githubLineUrl`, `openLocalBranch` (Task 4), `review` (`src/engine/review.ts`), `renderReview` (`src/engine/render/body.ts`), `createModelClient`, `createJevScorer`, `contractFile`, `repoConfigFor`.
- Produces: `main` reviews and prints. Internal helpers are the implementer's.

What it does (spec 4.2–4.5):
- **Building the review**, as `prepareRun` in `src/eval/cli.ts` does: `model` from `createModelClient(config.model, { fetch, sleep })`, `contract` read from `join(import.meta.dirname, '..', '..', 'contract', contractFile(config))`, `clock`, `token` (16 random hex characters), `log` that drops every entry, `scorer` when `config.scorer` is set, `toolChoice: 'auto'` when the config says so, and `progress`. No MCP server, memory, reusable scores or context provider.
- **The input**: `{ pullRequest: info, trigger: 'automatic', repoConfig: repoConfigFor(config, '<owner>/<repo>'), limits: { inputTokensPerCall, batchesPerReview, modelTimeoutSeconds: config.model.timeoutSeconds }, asOf: clock(), earlier: null }`.
- **The label** of a review: `<owner>/<repo>#<n>` for a pull request; `<head branch> against <--base as written>` for a branch.
- **Each pull request**, one after another: the reader made with the token. `null` → err `<label> was not found, or the token cannot read it.`; state `merged` or `closed` → err `<label> is <state>: only open pull requests are reviewed.`; a rejection → err `<label> could not be read (<code>).` Each of these marks the run failed and goes on to the next. The source is `createGithubReadSource({ token, fetch })`; links are `githubLineUrl(info, file, span)`.
- **The branch**: `openLocalBranch({ cwd, base, head, env })`. `no_merge_base` → err `<base> and <head> have no common commit. In a shallow clone, fetch more history (git fetch --unshallow) and try again.` and return 1; any other rejection not handled in Task 5 → err `<label> could not be read (<code>).` and return 1. `uncommitted` true → err `Uncommitted changes are not reviewed: only what is committed up to HEAD is.` No links.
- **One review**: the files are listed once, before the engine, and the engine is given a source whose `listFiles` returns that same list. A rejection → `could not be read` as above. err `<label>: <n> changed files` (`1 changed file` for one). With none: out `# <label>\n\nNo changed files: nothing to review.\n\n`; no model call; completed. Else `review(input, deps)`, with `progress` printing err `<label>: batch <ended> of <batches> done` each time `ended` grows. out `# <label>\n\n<body>\n\n`, with `body` from `renderReview(result, { trigger: 'automatic', requestedBy: null, lineUrl, inline: false })`. Then err `<label>: cost <c>, models <m>` (models joined by `, `, `none` when empty), or on `status: 'failed'` err `<label>: the review failed (<stage>: <code>).` and the run is failed.
- **The end**: err `Total cost: <c>`, the sum of every review's `usage.cost`. Costs are written with `toFixed(4)`. Return 1 when anything failed, else 0.
- A code in a message is the error's message when it matches `^[a-z][a-z0-9_]*$`, else `unexpected_error`.

- [ ] **Step 1: Failing tests** in `src/cli/main.test.ts`, with a config file in the temporary `home` and `fetch` stubbing GitHub (route table as in `access.test.ts`) and the model (one `chat/completions` answer that calls `submit_review` with arguments such as `{ overview: '...', findings: [], files: [] }`, model `vendor/model-a`, and `usage.cost: 0.001` so the cost lines read `0.0010`; see `src/engine/model/client.test.ts` for the wire form and `src/engine/review.test.ts` for answers):
  - `reviews an open pull request and prints its body`: returns 0; out starts `# acme/shop#7\n\n` and holds `## Summary` and the overview; err holds `acme/shop#7: 1 changed file`, `acme/shop#7: cost 0.0010, models vendor/model-a` and `Total cost: 0.0010`; no request other than GET was sent to GitHub.
  - `a merged pull request is skipped`: out empty, err `acme/shop#7 is merged: only open pull requests are reviewed.`, returns 1.
  - `one bad target among several`: `acme/shop#7`, `acme/shop#8` (404), `acme/shop#9`; both good ones are printed in that order, err holds the not-found line for `#8`, returns 1.
  - `a failed review returns 1`: the model answers 500 every time (the io's `sleep` resolves at once); out holds `The review could not be completed`, err holds `the review failed (model: `.
  - `reviews a local branch`: in a `makeRepo()` with `main` and `feat/x`, `cwd` the repository, `--base main`; out starts `# feat/x against main\n\n`, the model's request holds `Pull request: none yet (a local branch)`, and no GitHub request is made.
  - `an empty range asks no model`: `--base main` on `main` itself prints `No changed files: nothing to review.` and returns 0 with no `fetch` call.
  - `uncommitted changes are warned about`.
  - `--base origin/main is given to the engine as main`: a config with `model.effort.elevated: { reasoning: { effort: high } }` and the default `repositories.defaults.primaryBranches` (`main`, `master`); with `--base origin/main` (a remote-tracking ref made as in Task 4) the model request's body holds `reasoning: { effort: 'high' }`, and with a base branch named `topic` it does not.
  - `no common commit returns 1` with the shallow-clone hint.
  - `nothing printed drives a terminal`: the model's overview and the branch's commit message hold ESC and BEL; neither reaches `out` or `err`.
- [ ] **Step 2:** Run the file; the new tests fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the file; all pass. Run `npm test`, typecheck and lint.
- [ ] **Step 5:** Commit `feat(cli): run and print local reviews`.

### Task 7: the package, built in CI and published by each release

**Files:**
- Create: `tsconfig.build.json`
- Modify: `package.json`, `.gitignore`, `.dockerignore`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`
- Test: `test/package.test.ts`

**Interfaces:**
- Consumes: `src/cli/main.ts` (Tasks 5–6).
- Produces: `npm run build` writes `dist/` with `dist/cli/main.js`; `npm pack` holds `dist/`, `contract/*.md`, `NOTICE`, the README, the licence and `package.json`.

- [ ] **Step 1: Failing test** `test/package.test.ts`: `package.json` has no `private`, `bin` is `{ "visto-ai": "dist/cli/main.js" }`, `files` is `["dist/", "contract/*.md", "NOTICE"]` (npm adds the README, the licence and `package.json` on its own, not `NOTICE`), `scripts.prepack` runs the build, `repository` is `{ "type": "git", "url": "git+https://github.com/visto-ai/visto-ai.git" }`; `tsconfig.build.json` has `rootDir` `src`, `outDir` `dist`, `noEmit` false, `rewriteRelativeImportExtensions` true and `files` `["src/cli/main.ts"]`; `src/cli/main.ts` starts with `#!/usr/bin/env node\n`. Then, parsing the workflows with `yaml` as `test/guide/workflow.test.ts` does:
  - `ci.yml`'s job runs `npm run build`, `node dist/cli/main.js --help` and `npm pack --dry-run`, in that order, after `npm test`.
  - `release.yml` has a job `npm` that `needs: tag`, with `permissions` exactly `{ contents: 'read', 'id-token': 'write' }`; its checkout's `ref` is `${{ needs.tag.outputs.tag }}`; its `run` lines are `npm ci` then `npm publish --access public`; no step of it names a secret or `NODE_AUTH_TOKEN`; no `run` line interpolates an expression.
  - `release.yml`'s top-level `permissions` stay `{ contents: 'read' }`, and the `github-release` job's `needs` stay `[tag, image]`.
- [ ] **Step 2:** Run it; it fails.
- [ ] **Step 3:** Write `tsconfig.build.json` (extends `./tsconfig.json`, `include: []`); in `package.json` remove `private`, add `repository`, `bin`, `files`, `"build": "node -e \"require('node:fs').rmSync('dist', { recursive: true, force: true })\" && tsc -p tsconfig.build.json"` and `"prepack": "npm run build"`. Add `dist/` to `.gitignore` and `.dockerignore`. In `ci.yml`, after `npm test`: `npm run build`, then `node dist/cli/main.js --help`, then `npm pack --dry-run`. In `release.yml`, a job `npm` after `tag`: `actions/checkout@v4` at the tag, `actions/setup-node@v4` with `node-version: '26'` (no `registry-url`, so no token file is written), `npm --version` (trusted publishing needs 11.5.1 or later), `npm ci`, `npm publish --access public`.
- [ ] **Step 4:** Run the test; it passes. Run `npm run build`, `node dist/cli/main.js --help` (prints `USAGE`, exit 0) and `npm pack --dry-run` (lists `dist/cli/main.js` and `contract/review-contract.md`, no `src/`, no test file). Then `npm pack`, install the `.tgz` into a temporary folder outside the repository with `npm install --prefix <tmp> <tgz>`, and run `<tmp>/node_modules/.bin/visto-ai --help` (prints `USAGE`, exit 0). Remove `dist/`, the `.tgz` and the temporary folder.
- [ ] **Step 5:** Commit `build: package the visto-ai command, build it in CI and publish it on release`.

### Task 8: the guide

**Files:**
- Create: `docs/guide/local-review.md`
- Modify: `docs/guide/sidebar.json` (`"local-review"` after `"quick-start"`), `README.md` (a short "Review locally" paragraph and the link the guide check requires), `docs/guide/repository-layout.md` (rows for `src/cli` and `src/forge/git`), `docs/guide/development.md` (`npm run build`, running from a checkout, and that each release publishes the package to npm through the release workflow's `npm` job with trusted publishing, with the owner's one-time setup of design 4.6)

- [ ] **Step 1:** Write the page, with the front matter the guide check requires (`title`, `description`): what it is for; install (`npm install -g visto-ai`, or `npx visto-ai`, and from a checkout `node src/cli/main.ts`); the config file and its default path with the three-line example, and why a small file of its own is better than the service's (the loader reads every environment variable a file names, the database's included); the pull request form and `GITHUB_TOKEN=$(gh auth token)`; the branch form, `--base origin/dev` after a fetch, and the uncommitted warning; what is printed and the exit codes; what a local review does not do (spec section 3's non-goals, in a person's words). No line saying a feature was or was not tried.
- [ ] **Step 2:** Run `node --import ./test/setup.ts --test test/guide/check.test.ts` and `npm test`; all pass.
- [ ] **Step 3:** Commit `docs: the local review guide page`.
