---
title: Introduction
description: Visto AI is an open-source, self-hosted AI reviewer for GitHub pull requests that scores which parts of each change still need a human.
---

Visto AI is an open-source, self-hosted AI reviewer for GitHub pull requests. It looks for the problems a careful reviewer would comment on, holds any finding that can block a merge to a failure it can demonstrate, and scores which parts of each change still need a person to read them.

## Live demo

[demo.visto-ai.com](https://demo.visto-ai.com) runs Visto AI on every pull request of its own repository, [visto-ai/visto-ai](https://github.com/visto-ai/visto-ai), on a free model. Sign in with any GitHub account and look around as a viewer: the overview, the activity, every review with its scores and findings, the repositories and the memory.

**Try it on your own change.** Open a pull request to [visto-ai/visto-ai](https://github.com/visto-ai/visto-ai) (not a draft): the demo reviews only pull requests opened there, not ones inside a fork. The quickest way is to edit any file on GitHub: it makes the fork for you and offers the pull request. The review starts as soon as it is opened: watch it move through its stages under **In review now** on the demo's [Activity](the-ui.md#activity) page, then read it on your pull request, usually within a few minutes. Push again and it reviews the new commits. A pull request from a fork is never [approved automatically](automatic-approval.md).

The same reviews are on GitHub, where developers see them: [#63](https://github.com/visto-ai/visto-ai/pull/63) was approved automatically, and [#61](https://github.com/visto-ai/visto-ai/pull/61) had two blocks sent to a person and two findings on their lines.

## Why Visto AI

AI now writes a large share of the code that reaches review, and teams increasingly hand the review to AI as well. What gets lost is the decision that matters most: which of these changes still needs a person?

Visto AI answers two questions on every pull request:

1. **What is wrong with this change?** Bugs, security, performance and maintainability problems worth fixing. A `[blocker]` or `[major]` finding must come with a concrete failure scenario; everything else is `[minor]`. No style comments.
2. **Which parts need a human reviewer, and why?** Every changed block gets a score from 0% to 100%. Blocks at or above a threshold (70% by default) are listed for a person, with the lines to read and the reason.

The result: reviewers spend their attention on the few changes that carry real decisions, low-risk pull requests can be approved without waiting, and you can show the numbers that justify both.

## What it does

- **Findings.** Tagged `[blocker]`, `[major]` or `[minor]`. Only a blocker or a major, which must be demonstrated, can hold a merge. Test, documentation, generated, vendored and lock files are scored but never get findings. Which files these are is decided by path ([focus.ts](../../src/engine/context/focus.ts)).
- **A human-review score** for every changed block, with a reason for each block that needs a person. Teams can list paths that always need one in [`.visto-ai.yml`](visto-ai-yml.md). See [The score](the-score.md).
- **Reviews that follow the pull request**: on every push, incrementally after the first, on `/review`, with follow-ups in its own earlier threads and scores that stay stable across reviews. See [Scores across reviews](scores-across-reviews.md).
- **Automatic approval** *(opt-in, per repository)*: the review is posted as an approval when every file is reviewed, nothing is at or above the threshold, no major or blocker finding is open, the pull request is not a draft or from a fork, and the base branch dismisses stale approvals. A new commit withdraws it, and an audit sample (5% by default) is still sent to a person. See [Automatic approval](automatic-approval.md).
- **A merge gate** *(opt-in)*: a required check that blocks a merge while a major or blocker finding is unanswered. See [The merge gate](merge-gate.md).
- **Learning by retrieval** *(opt-in)*: where people stepped in on earlier pull requests, lessons from replies that showed a finding was wrong, and reverts are stored and shown to later reviews of the same repository. No model is ever fine-tuned. See [Memory](memory.md).
- **A web UI** with an overview, activity, every review, repositories, memory and settings. See [The UI](the-ui.md).
- **Extensible** with your own [extension modules](extension-modules.md) and [MCP servers](mcp-tools.md).
- **Self-hosted**: one container and Postgres, with your own GitHub App and your own model key. The project runs no hosted service.
- **Your choice of model**: [OpenRouter](https://openrouter.ai) out of the box, or any OpenAI-compatible endpoint.
- **Measured before trusted**: [replay](replay.md) findings and [backtest](backtest.md) scores against past pull requests, with no side effects.

## Get started

1. [Quick start](quick-start.md): run the prebuilt Docker image and connect it to GitHub, in dry run.
2. [Create the GitHub App](create-the-github-app.md): the app Visto AI acts through.
3. [Leave dry run](leave-dry-run.md): start posting reviews once you trust what you see.

## Find your way

| If you want to | Read |
|---|---|
| Understand the score and how a review is made | [The score](the-score.md), [How a review runs](how-a-review-runs.md), [Scores across reviews](scores-across-reviews.md) |
| Let safe pull requests merge sooner | [Automatic approval](automatic-approval.md), [The merge gate](merge-gate.md), [Inline notes](inline-notes.md) |
| Make it learn from your team | [Memory](memory.md), [Lessons and reverts](lessons-and-reverts.md) |
| Use a dedicated model for the score | [A second scorer](second-scorer.md) |
| Give it your tickets, docs or tools | [Extension modules](extension-modules.md), [The extension contract](extension-contract.md), [MCP tools](mcp-tools.md) |
| Configure and operate it | [Configuration](configuration.md), [.visto-ai.yml](visto-ai-yml.md), [Running the service](running-the-service.md), [The UI](the-ui.md) |
| Measure it on your own history | [Replay](replay.md), [Backtest](backtest.md), [Benchmark](benchmark.md) |
| Contribute | [Development](development.md), [Repository layout](repository-layout.md) |

Releases and their notes are on the [releases page](https://github.com/visto-ai/visto-ai/releases); the source is on [GitHub](https://github.com/visto-ai/visto-ai).
