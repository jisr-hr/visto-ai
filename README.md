<p align="center">
  <img src="assets/icon.svg" width="96" alt="Visto AI icon">
</p>

<h1 align="center">Visto AI</h1>

<p align="center">
  <strong>The self-hosted AI code reviewer that tells you which changes still need a human.</strong>
</p>

<p align="center">
  <a href="https://github.com/visto-ai/visto-ai/actions/workflows/ci.yml"><img src="https://github.com/visto-ai/visto-ai/actions/workflows/ci.yml/badge.svg?branch=dev" alt="CI"></a>
  <a href="https://github.com/visto-ai/visto-ai/releases/latest"><img src="https://img.shields.io/github/v/release/visto-ai/visto-ai" alt="Latest release"></a>
  <a href="https://hub.docker.com/r/vistoaichecker/visto-ai"><img src="https://img.shields.io/docker/v/vistoaichecker/visto-ai?label=docker&sort=semver" alt="Docker image"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-blue" alt="Licence: Apache-2.0"></a>
</p>

<p align="center">
  <a href="https://demo.visto-ai.com"><strong>Live demo</strong></a> ·
  <a href="https://visto-ai.com">Website</a> ·
  <a href="https://visto-ai.com/docs">Documentation</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#contributing">Contributing</a>
</p>

---

AI now writes a large share of the code that reaches review, and teams increasingly hand the review to AI as well. What gets lost is the decision that matters most: **which of these changes still needs a person?**

Visto AI reviews every pull request on your GitHub repositories and answers two questions:

1. **What is wrong with this change?** Bugs, security holes, performance and maintainability problems worth fixing. A finding that can block a merge must come with a concrete failure scenario. No style nits.
2. **Which parts need a human, and why?** Every changed block gets a score from 0% to 100% for how much it needs a person's judgement. Blocks at or above your threshold are listed for a reviewer, with the exact lines and the reason.

Reviewers read only what is risky. Low-risk pull requests can be approved automatically and merge without waiting. And it all runs on your servers, with the model you choose.

## Live demo

**[demo.visto-ai.com](https://demo.visto-ai.com)** runs Visto AI on every pull request of this repository, on a free model. Sign in with any GitHub account and look around as a viewer: the overview, the activity, every review with its scores and findings, the repositories and the memory.

**Try it on your own change.** Open a pull request to this repository (not a draft): the demo reviews only pull requests opened here, not ones inside a fork. The quickest way is to edit any file on GitHub: it makes the fork for you and offers the pull request. The review starts as soon as it is opened: watch it move through its stages under **In review now** on the demo's Activity page, then read it on your pull request, usually within a few minutes. Push again and it reviews the new commits. A pull request from a fork is never approved automatically.

The same reviews are on GitHub, where developers see them: [#63](https://github.com/visto-ai/visto-ai/pull/63) was approved automatically, and [#61](https://github.com/visto-ai/visto-ai/pull/61) had two blocks sent to a person and two findings on their lines.

## What a review looks like

Visto AI posts its review as an ordinary GitHub pull request review. Findings land as comments on the lines they are about, and the review body says where a person is needed:

> ## Summary
>
> Lets admins issue partial refunds from the order page, and adds tests for the new limits.
>
> ## Human review
>
> A person should read these parts. Each is at or above 70%.
>
> **`src/billing/refunds.ts`**
> - lines 41-58, 86% `business_rule` — Refunds over the order total are now allowed for admins
>
> ## Findings
>
> - **\[major]** `src/billing/refunds.ts:52` — A refund of exactly the remaining balance is refused: the check uses < where the rule allows <=, so an order can never be fully refunded in parts.
>
> ## Overall
>
> 0 blocker, 1 major, 0 minor. Human review: needed (highest score 86%).

The test file and the refactor in the same pull request scored low, so the reviewer is sent to eighteen lines instead of the whole diff.

## Features

- **Findings you can act on.** `[blocker]` and `[major]` findings must describe how the code fails. Everything else is `[minor]`. Tests, docs, generated, vendored and lock files are scored but never get findings.
- **A human-review score for every block.** A file with ten changes, one of them a real decision, sends the reviewer to that one change. Teams can mark paths that always need a person in a [`.visto-ai.yml`](https://visto-ai.com/docs/visto-ai-yml/) file. The same file holds the team's review rules in plain language, and files such as AGENTS.md are read as context. See [The score](https://visto-ai.com/docs/the-score/).
- **Reviews that follow the pull request.** A review on every push (after 180 quiet seconds, so a burst of pushes gives one review), incremental reviews of later commits, `/review` on demand, and follow-ups in its own earlier threads. Scores stay stable across reviews.
- **Automatic approval** *(opt-in, per repository)*. Approves when every file is reviewed, nothing reaches the threshold, no serious finding is open and the base branch dismisses stale approvals. It can run in shadow first: it decides and records what it would do, and posts no approval. A new commit withdraws it, and an audit sample (5% by default) still goes to a person.
- **A merge gate** *(opt-in)*. A required check that blocks the merge while a major or blocker finding is unanswered, with `/done`, a skip for one team, and `shadow` and `bypass` modes for a safe rollout.
- **Inline notes** *(opt-in)*. A short comment in the diff on each block that needs a person.
- **Memory and lessons** *(opt-in)*. Learns where people stepped in on earlier pull requests, from replies that show a finding was wrong, and from reverts, and feeds that back into later reviews. Learning works by retrieval: no model is fine-tuned, and nothing is shared between repositories.
- **A web UI.** Overview, activity, every review with its scores, repositories, memory and settings, with password or GitHub sign-in and admin and viewer roles.
- **Extensible.** Bring context from your ticket system, chat or docs through [extension modules](https://visto-ai.com/docs/extension-modules/), and give the model read-only tools through [MCP servers](https://visto-ai.com/docs/mcp-tools/).
- **Your model, your bill.** Works with [OpenRouter](https://openrouter.ai) out of the box and with any OpenAI-compatible endpoint, with fallback models, an optional [second scorer](https://visto-ai.com/docs/second-scorer/) and a daily spend limit.
- **Self-hosted.** One container plus Postgres. Your code leaves your server only for the model endpoints, MCP servers and extensions you configure. The project runs no hosted service and collects nothing.
- **Measured before trusted.** [Replay](https://visto-ai.com/docs/replay/) and [backtest](https://visto-ai.com/docs/backtest/) the reviewer on pull requests you already merged, with no side effects, before you let it near your merges.

## Quick start

You need a server with Docker, a GitHub account that can create a GitHub App, and a model API key. The prebuilt image is on Docker Hub as [`vistoaichecker/visto-ai`](https://hub.docker.com/r/vistoaichecker/visto-ai) for `linux/amd64` and `linux/arm64`, so you do not need to clone the repository:

```bash
mkdir visto-ai && cd visto-ai
curl -fsSLO https://raw.githubusercontent.com/visto-ai/visto-ai/main/compose.yaml
curl -fsSL https://raw.githubusercontent.com/visto-ai/visto-ai/main/config.example.yml -o config.local.yml
curl -fsSL https://raw.githubusercontent.com/visto-ai/visto-ai/main/env.example -o .env
```

Then:

1. **Create the GitHub App.** `npm run app:create` registers it from a manifest with every permission set (it runs from a checkout with Node 26 and needs nothing installed), or you can [create it by hand](https://visto-ai.com/docs/create-the-github-app/#create-the-app-by-hand).
2. **Fill in `.env` and `config.local.yml`**: your database password, model key, the app's id and keys, and the model to use.
3. **Start it**:

   ```bash
   docker compose up -d --wait
   ```

4. **Watch it in dry run.** The example config starts with `dryRun: true`: every pull request is reviewed and recorded, and **nothing is posted to GitHub** until you set `dryRun: false`.

The [Quick start guide](https://visto-ai.com/docs/quick-start/) walks through every step, including the web UI and putting the service behind HTTPS. If you already run Postgres, you can [use plain `docker run`](https://visto-ai.com/docs/quick-start/#run-it-with-docker-run-instead) without Compose. To build from source, clone the repository and run `docker compose up -d --build --wait`.

### Review on your machine

To try it without setting up the service, the `visto-ai` command runs the same review locally and prints it, on open pull requests or on a branch before you open its pull request. It needs Node 26 and a config file that names your model:

```bash
npx visto-ai review --base origin/dev
GITHUB_TOKEN=$(gh auth token) npx visto-ai review acme/shop#123
```

Nothing is posted. See [Review on your machine](https://visto-ai.com/docs/local-review/).

## How it works

```mermaid
flowchart LR
    GH[GitHub App webhook] --> Q[Queue]
    Q --> R[Read the pull request]
    R --> C[Build context<br/>diff, files, tests,<br/>memory, extensions]
    C --> M[Model<br/>submit_review]
    M --> V[Check the answer]
    V --> P[Post the review<br/>findings + scores]
    P --> G[Merge gate /<br/>automatic approval]
```

The review engine is one function that reads a pull request and returns a structured review. It never writes anywhere, which is what lets the evaluation tools run it on past pull requests safely. Everything that comes from the pull request is wrapped as untrusted data before it reaches the model, secret files are never sent, and the model must answer through a single tool call, so its answer is checked data rather than free prose. The service renders and posts the review itself. Read the full path in [How a review runs](https://visto-ai.com/docs/how-a-review-runs/).

**What the score means**

| Score | Meaning | Examples |
|---|---|---|
| 0–19% | No judgement involved | Generated files, formatting, documentation text |
| 20–39% | Mechanical | A rename, new tests that mirror existing behaviour |
| 40–69% | A local behaviour change that follows an existing pattern | A bug fix inside one function |
| 70–89% | A decision | A changed business rule, data model, public contract or permission check; a new dependency; a weakened test |
| 90–100% | A decision that is costly to get wrong | Authentication, tenant isolation, an irreversible data migration, billing |

The threshold is 70% by default and can be set per repository.

## Configuration

The deployment is one YAML file, `config.local.yml`, documented key by key in [config.example.yml](config.example.yml); an unknown key is an error. Secrets stay in `.env` and the config names them as `{ env: VARIABLE }`. Teams can commit a [`.visto-ai.yml`](https://visto-ai.com/docs/visto-ai-yml/) to list paths that always need a human. Once the service runs, admins can change most settings in the web UI. See [Configuration](https://visto-ai.com/docs/configuration/).

## Commands in a pull request

| Comment | What it does |
|---|---|
| `/review` | Reviews the pull request now, or re-checks the last review's head. |
| `/done` | With the merge gate on: says the pull request is ready, and asks for the review the check waits for. |
| `/ai-review-skip <reason>` | With the merge gate on: a member of the skip team lets the current commit through, with a reason. |

## Documentation

The full guide is at **[visto-ai.com/docs](https://visto-ai.com/docs)**, and its source is in [docs/guide](docs/guide).

| Start here | Concepts | Features |
|---|---|---|
| [Introduction](https://visto-ai.com/docs/) | [The score](https://visto-ai.com/docs/the-score/) | [Automatic approval](https://visto-ai.com/docs/automatic-approval/) |
| [Quick start](https://visto-ai.com/docs/quick-start/) | [How a review runs](https://visto-ai.com/docs/how-a-review-runs/) | [The merge gate](https://visto-ai.com/docs/merge-gate/) |
| [Review on your machine](https://visto-ai.com/docs/local-review/) | [Scores across reviews](https://visto-ai.com/docs/scores-across-reviews/) | [Inline notes](https://visto-ai.com/docs/inline-notes/) |
| [Create the GitHub App](https://visto-ai.com/docs/create-the-github-app/) | | [Memory](https://visto-ai.com/docs/memory/) |
| [Leave dry run](https://visto-ai.com/docs/leave-dry-run/) | | [Lessons and reverts](https://visto-ai.com/docs/lessons-and-reverts/) |
| | | [A second scorer](https://visto-ai.com/docs/second-scorer/) |
| | | [The UI](https://visto-ai.com/docs/the-ui/) |

| Extend | Reference | Measure |
|---|---|---|
| [Extension modules](https://visto-ai.com/docs/extension-modules/) | [Configuration](https://visto-ai.com/docs/configuration/) | [Replay](https://visto-ai.com/docs/replay/) |
| [The extension contract](https://visto-ai.com/docs/extension-contract/) | [.visto-ai.yml](https://visto-ai.com/docs/visto-ai-yml/) | [Backtest](https://visto-ai.com/docs/backtest/) |
| [MCP tools](https://visto-ai.com/docs/mcp-tools/) | [Running the service](https://visto-ai.com/docs/running-the-service/) | [Benchmark](https://visto-ai.com/docs/benchmark/) |
| | [Development](https://visto-ai.com/docs/development/) | |
| | [Repository layout](https://visto-ai.com/docs/repository-layout/) | |

The rules the review model follows are in [contract/review-contract.md](contract/review-contract.md). Benchmark write-ups are in [docs/benchmarks](docs/benchmarks).

## Releases

Visto AI follows [semantic versioning](https://semver.org). Each release is published on the [releases page](https://github.com/visto-ai/visto-ai/releases) with notes built from the commit messages, and as a Docker image tagged with its version and `latest`. Pin a version in production. A breaking change bumps the major version, so read the release notes before you upgrade.

## Development

Requires Node 26 or later. TypeScript runs directly; the service has no build step.

```bash
npm ci
npm test
npm run typecheck
npm run lint
```

Tests never reach the network: the test setup blocks sockets and `fetch` and clears credential variables. The web UI is its own package in `ui/` (React, TypeScript, Vite, Tailwind CSS):

```bash
npm --prefix ui ci
npm --prefix ui test
npm --prefix ui run build
```

See [Development](https://visto-ai.com/docs/development/) and [Repository layout](https://visto-ai.com/docs/repository-layout/).

## Contributing

Contributions are welcome: bug reports, documentation fixes and code.

- **Open an issue** before a large change, so we can agree on the approach first.
- **Branch from `dev` and open your pull request against `dev`.** `main` holds releases only.
- **Use [Conventional Commits](https://www.conventionalcommits.org)** for commit messages and the pull request title, for example `fix(gate): keep the check queued after a push`. CI checks this, and release notes are built from it.
- **Keep CI green.** Run the checks in [Development](#development) before you push, and add tests with your change.

## Security

Please do not report a security issue in a public issue. Use GitHub's [private vulnerability reporting](https://github.com/visto-ai/visto-ai/security/advisories/new) instead, and we will reply there.

## Licence

[Apache-2.0](LICENSE). Copyright 2026 The Visto AI authors; see [NOTICE](NOTICE).
