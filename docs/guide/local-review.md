---
title: Review on your machine
description: Run a Visto AI review from the command line with npm, on open pull requests or on a branch before you open its pull request, with no service to set up.
---

The `visto-ai` command runs the same review the service runs, on your own machine, and prints it. It needs no GitHub App, no webhook, no database and no Docker: a config file that names your model, and for pull requests a GitHub token. Nothing is posted anywhere.

It reviews two things:

- **Open pull requests**, by reference: `visto-ai review acme/shop#123`.
- **A branch before you open its pull request**, against the branch it will go into: `visto-ai review --base origin/dev`.

The review is the one the service posts: a summary, the human-review section with each changed block's score, the findings, and the overall line that says whether a person needs to read the change. See [The score](the-score.md) for what the scores mean.

## Install

You need Node 26 or later.

```bash
npm install -g visto-ai
```

Or run it without installing:

```bash
npx visto-ai review --base origin/dev
```

From a checkout of this repository, `node src/cli/main.ts review ...` runs the same command with no build.

## The config file

The command reads `~/.config/visto-ai/config.yml`, or the file you pass with `--config <file>`. The smallest file that works names the model and its key:

```yaml
model:
  apiKey: { env: OPENROUTER_API_KEY }
  model: vendor/model-a   # a model id your endpoint serves
```

`apiKey` takes either form: `{ env: NAME }` names the environment variable that holds the key, and a plain value is the key itself (`apiKey: <your key>`). The same goes for `scorer.apiKey`. A key written in the file is read by anyone who can read the file, so keep it to yourself (`chmod 600 ~/.config/visto-ai/config.yml`).

It is the service's config format, read by the same loader with the same checks, but for that one difference: the service takes every secret as `{ env: NAME }`. So `baseUrl`, `fallbacks`, `effort`, `prices` and `toolChoice` work as they do there ([Configuration](configuration.md)). The command also uses `scorer` ([A second scorer](second-scorer.md)), `limits.inputTokensPerCall`, `limits.batchesPerReview` and `repositories` (each repository's threshold and primary branches). It ignores every other block.

Keep a small file of its own rather than pointing it at your service's config: the loader reads every environment variable a file names, the database's included, and refuses the file when one is not set.

## Review pull requests

```bash
export GITHUB_TOKEN=$(gh auth token)
visto-ai review acme/shop#123 https://github.com/acme/shop/pull/124
```

- A pull request is `owner/repo#number` or its address on github.com. Give as many as you like; they are reviewed one after another.
- `GITHUB_TOKEN` is any token that can read the repository. The command only reads.
- Only open pull requests are reviewed. A merged or closed one is skipped with a line that says so.
- The repository's `.visto-ai.yml` is read from its default branch, as the service reads it ([.visto-ai.yml](visto-ai-yml.md)).
- Links in the review point to the lines on GitHub.

## Review a branch before its pull request

Run it inside the repository, on your branch:

```bash
git fetch
visto-ai review --base origin/dev
```

- The review covers the commits from where your branch left `--base` up to `HEAD`, as a pull request into that branch would show them. Use `--head <ref>` to review another branch without checking it out.
- Pass the remote branch (`origin/dev`) after a fetch: your local `dev` may be behind. The command never fetches.
- Only committed changes are reviewed. When your work tree has changes that are not committed, the command says so and reviews the commits.
- The model is told the branch's name, the messages of its commits and their author, in place of a pull request's title, description and author.
- `.visto-ai.yml` is read from the tip of `--base`, so a change to it on your branch does not change its own review.
- Rules and instruction files are read from the `--base` tip, so a branch's own edit to them does not shape its own review.
- The command only reads the repository: it never checks out, fetches or writes, in the work tree or under `.git`.

## What it prints

The review goes to standard output, so you can save it:

```bash
visto-ai review --base origin/dev > review.md
```

Progress goes to standard error, one line for each step: reading the pull request, the number of changed files, the batches sent to the model, each batch as it ends, the scorer when there is one, and each review's time, cost and the models that answered; then the total cost.

```text
acme/shop#7: reading the pull request
acme/shop#7: 14 changed files
acme/shop#7: sending 3 batches to vendor/model-a
acme/shop#7: batch 1 of 3 done (0:48)
acme/shop#7: batch 3 of 3 done (2:10)
acme/shop#7: done in 2:12, cost 0.0123, models vendor/model-a
Total cost: 0.0123
```

In a terminal, a spinner under these lines names what the review is waiting on (reading files, the model or the scorer) and how long it has run. It is erased before the review is printed. Elsewhere, as in CI or when standard error is redirected, and with `TERM=dumb`, a line such as `acme/shop#7: still waiting on the model (1:30)` is added after 30 seconds with no other line instead.

The exit code is `0` when every review completed, whatever it found, or there was nothing to review; `1` when a review failed or a target could not be read (the others still run); `2` for a mistake in the command, a missing config or token, or a folder that is not a repository.

## What a local review leaves out

A local review has no service behind it, so it has none of what the service keeps between reviews: [memory](memory.md) and [lessons](lessons-and-reverts.md), scores carried across reviews, incremental reviews and re-checks, and threads on earlier findings. It does not run the [merge gate](merge-gate.md) or [automatic approval](automatic-approval.md), and it opens no [MCP tools](mcp-tools.md) or [extension modules](extension-modules.md).
