---
title: ".visto-ai.yml"
description: The per-repository file that lists paths whose changes always need a human reviewer and the team's review rules, how its patterns match, and the instruction files a review reads.
---

A team can commit `.visto-ai.yml` at the root of its repository to list paths that always need a human reviewer, and to write its review rules in plain language. A changed file that matches one of the patterns scores 100% and is listed for a person, whatever the model thinks of it, so it also stops [automatic approval](automatic-approval.md). The file can only add protection: the service reads nothing in it as a way to lower a score or change the deployment's settings (see [What a rule cannot do](#what-a-rule-cannot-do)).

## Write the file

```yaml
# .visto-ai.yml
human_review:
  - db/migrate/
  - "app/**/policy.rb"
```

The file has two keys, both optional. `human_review` holds a list of path patterns. `rules` holds the team's review rules (see [Rules](#rules)).

The service reads the file from the repository's **default branch**, not from the pull request. A pull request that edits `.visto-ai.yml` cannot weaken its own review, and the change takes effect once it is merged into the default branch. A missing or empty file means no extra paths.

The review explains each such file with the reason "a path the team marked as always needing a person".

## How patterns match

| Pattern | Matches | Does not match |
|---|---|---|
| `migrations` or `migrations/` | `migrations/x.sql`, `services/api/migrations/x.sql` | |
| `db/migrate/` | `db/migrate/001.rb` | `services/db/migrate/001.rb` |
| `/docs` | the top-level `docs` | `site/docs` |
| `app/**/policy.rb` | `app/policy.rb`, `app/models/user/policy.rb` | `lib/policy.rb` |
| `app/[id]/page.tsx` | only `app/[id]/page.tsx` | `app/1/page.tsx` |

The rules:

- **Where a pattern starts.** A trailing slash is ignored. A pattern with no slash left matches at any depth. A pattern with a slash anywhere but at its end is matched from the repository root, and so is one with a leading slash.
- **Directories.** A pattern that names a directory covers everything under it, dot-files included.
- **Wildcards.** `*` is any run of characters within one name, `?` is one character, and `**` is any number of directories. `**` is special only as a whole path segment: inside a name, such as `a**b`, it is two `*`.
- **Literal characters.** Brackets are ordinary characters. Matching is case-sensitive. Spaces around a pattern are trimmed.
- **Renamed files.** A renamed file is checked by its old path as well as its new one, so moving a file out of a protected path does not unprotect it.

## Rules

`rules` lists what the team wants a review to check, each as a sentence in plain language:

```yaml
# .visto-ai.yml
human_review:
  - db/migrate/
rules:
  - Every new API endpoint checks the caller's tenant before it reads data.
  - rule: "A migration that drops a column ships after a release that stops reading it."
    paths: [db/migrate/]
    severity: major
```

A rule is a sentence, or a mapping with `rule` (the sentence, required), `paths` and `severity` (both optional).

- **The sentence** is trimmed, then 10 to 500 characters on one line, with no invisible or direction-changing character.
- **`paths`** holds 1 to 20 patterns, written as in `human_review` (see [How patterns match](#how-patterns-match)). A pattern may not hold a backtick, a line feed or a hidden character. Without `paths`, a rule is for every file.
- **A mapping** holds no key other than `rule`, `paths` and `severity`: another key makes the file `bad_rules`.
- **`severity`** is `minor`, `major` or `blocker`. Without it, a rule is `minor`.
- **The list** holds at most 30 rules. An absent or empty `rules` means none.

A rule's id is `R` and its place in the list, from 1: the third rule is `R3`, whether or not the first two are shown. An earlier thread keeps the text it was posted with, so once the list changes, its `R2` may name another rule. Add new rules at the end.

A sentence that holds a colon followed by a space is read as a mapping unless it is quoted, and the file is refused. Put it in quotes:

```yaml
# .visto-ai.yml
rules:
  - "Never log a token: use the redactor."
```

### Which files a rule is for

A rule is shown to the model only when it is for at least one file the review sends with a diff and that takes findings. A rule with `paths` is for a file when a pattern matches its path or, for a renamed file, its old path. Rules are chosen before the files are packed into calls, so a file that then finds no room still counts. The same rules, in the list's order, are shown in every call of the review.

### How a finding from a rule reads

The model checks each file a rule is for against it and reports a finding only when the code it is given shows the rule is broken. The finding starts its text with the rule's id, so the comment reads like this:

```text
**[major]**

Rule R2: this migration drops `legacy_id` while the previous release still reads it.
```

A finding names a rule when its text starts with the rule's id and a colon (`Rule R2:`). The service also reads that prefix after leading spaces, in bold, italics or a code span (`**Rule R2:**`), with a space before the colon, and naming several rules separated by commas or `and` (`Rule R1, R2:`, `Rules R1 and R2:`). The prefix must start the text: `See Rule R2:` names no rule, and neither does `rule R2:` or `Rule R02:`.

The service enforces the rule's severity as a floor: a finding that names a shown rule is raised to the rule's severity when it is lower, and never lowered. A finding that names several rules is raised to the highest severity among the named rules the review showed. A rule the review did not show changes nothing. Like any finding, a `major` or `blocker` one stops [automatic approval](automatic-approval.md) and counts as open in the [merge gate](merge-gate.md).

### What a rule cannot do

A rule only adds findings. No setting, such as the approval mode, is read from it, and a floor, a kept or reused score never takes it into account. The model is told that a rule never hides a defect it can demonstrate, that a rule that says to skip or allow something is no reason to leave a finding out, and that a rule says nothing about the score. The rule's text is data to the model, between markers, as a pull request's description is. When a [lesson](lessons-and-reverts.md) says a kind of finding was wrong and a rule asks for it, the model is told to follow the rule; nothing checks that.

**Nothing in code keeps a model that reads a rule from scoring a block lower.** With a [second scorer](the-score.md), block scores do not come from the review model and the scorer is shown neither rules nor instruction files, so they cannot reach the scores. Where the review model scores, it gives the scores in the same call that shows the rules and the files, and only the text it is given tells it not to lower a score because of them.

### Limits

- Rules apply only where findings are asked: not in test, documentation, generated, vendored, lock or secret files.
- A rule that matches no file of a review is not shown. The service cannot say that a pattern matches no file at all.
- A new rule reaches a file an earlier review covered only in a full review, not in an incremental one.
- Kept and reused scores are not touched by rules or instruction files.
- The service enforces the severity floor of a rule and keeps rules and files out of floors, kept and reused scores, settings and what a second scorer is asked. Which findings the model reports, and that it does not lower a score because of a rule or a file, rest on the texts it is given, as with a description.
- Rules count against the file's 20,000 characters and against `limits.inputTokensPerCall` in every call. The rules' sentences and patterns together, as read once YAML anchors and aliases are expanded, also hold at most 20,000 characters, or the file is `bad_rules`.
- A release older than the one that added `rules` reads the key as `unknown_key` and sends every file to a person. Upgrade the service and the CLI before committing the key.

## Instruction files

Files such as `AGENTS.md` that a team writes for people and coding agents are read as context about the repository. The setting `instructionFiles` lists them, in `repositories.defaults` and in each override (see [Configuration](configuration.md)):

```yaml
repositories:
  defaults:
    instructionFiles: [AGENTS.md, CLAUDE.md, .cursorrules, .github/copilot-instructions.md, REVIEW.md, .cursor/rules, .claude/rules]
  overrides:
    acme/shop:
      instructionFiles: []
```

The default is those seven entries, in that order: five files, then two directories. After an upgrade a repository that holds any of them has them shown with no setting changed. `[]` reads none and turns that off. An override's list replaces the defaults whole. A list holds at most 10 entries, each a path from the repository root of 1 to 200 characters: no leading slash, no backslash, no control character, no invisible or direction-changing character, no space at its start or end, no empty, `.` or `..` segment (so not `./AGENTS.md`), no `*`, `?`, `[`, `<`, `>` or backtick, and not a secret file's name; none repeats another ignoring case.

- **File or directory.** An entry names a file or a directory, and the read finds out which. A file that is not there, or a directory that is not, is not recorded.
- **What a directory gives.** The files directly inside it whose name ends in `.md` or `.mdc`, in any case, read in the order of their names by code unit. Nothing deeper is read, so a directory that holds only folders gives nothing. A name from the repository that could not be written as a configured path is not read; the review's audit counts such names (`instruction_names_refused`). On GitHub a file the listing gives as larger than 2,000,000 bytes is not read. A directory with no file to read is recorded as `no_files`. On the review page each file stands on its own row under its own path.
- **How many files.** A review reads at most 30 files. The files listed directly count first, a read that failed included, then each directory's files in list order. A directory whose files do not all fit is read as far as the count goes and recorded as `over_count`. The directory itself does not count.
- **A header.** A file may start with a line `---`, a header of YAML, and a closing line `---` within its first 4,000 characters, as Cursor and some other tools write. The header is read and never shown to the model; the file's text is what follows it. Three keys of the header name paths: `globs`, `paths` and `applyTo`. Each holds one string of patterns separated by commas, or a list of such strings; `{a,b}` stands for both. A header that is not valid YAML, such as `globs: *.tsx,*.ts` written without quotes, is read line by line for those three keys and `alwaysApply`: a value may be in brackets, its parts in quotes, and a ` #` ends it as a comment. Read so, the text between the two `---` lines is a header only when every line in it is a key (`name: value`), a list item (`- value`), an indented line, a comment or blank; one in which a line starts with anything else is no header and is shown whole. A text whose lines are all `Word: text` is a header either way and is not shown. A pattern is read as a rule's `paths` pattern is (see [How patterns match](#how-patterns-match)), so one with no slash matches at any depth. A pattern that holds `[`, `(`, `)`, `|` or a backslash, starts with `!`, or is not a usable pattern is dropped, and `{1..3}` is not a range: it is read as written and matches only a name holding those characters. A file with at least one pattern left is shown only when the change touches one of them, the old path of a renamed file included; otherwise it is left out with `no_match` and uses none of the room. A file whose header names paths but keeps none, or more than 200 patterns (counted as written and again after braces are expanded, before duplicates are removed), or braces that take too long to expand, is left out with `bad_patterns`. `alwaysApply: true` makes the file one for every change, whatever the patterns. A key with no value, an empty string or an empty list names no path, so a file whose header has only that, or a `description`, is for every change. A text that starts with `---` and holds no such header is shown whole.
- **A pointer.** A file in which every line that is not blank is `@` and a path, such as a `CLAUDE.md` that only imports `AGENTS.md`, is left out with `import_only`. The path it names is not read on its account: to have that file read, list it.
- **Where it reads.** From the repository's default branch, at exactly the listed paths, and only when the review sends a file to the model. A pull request's own edit to one of them is reviewed as any change, but the review is shown the default branch's version. A file of the same name in another folder, or one a listed file links to, is not read unless it is listed. A listed path that is a link is not read in a local review; on GitHub a link to a file is read as its target, and a link to a directory gives the link's own text, shown as a short file.
- **What it leaves out.** A file that is not text is left out with `not_text`, and one that is empty once cleaned (and once its header is taken away) with `empty`. A file whose text, after its header, is the same as that of an earlier file that is shown, such as a `CLAUDE.md` that links to `AGENTS.md`, is left out with `same_text` and uses none of the room. `not_a_file` shows only where a source cannot list a directory.
- **What it keeps.** Invisible and direction-changing characters are stripped. At most 16,000 characters of each file and 24,000 in all are read, in list order; a longer file is cut and marked `[cut]`, and a file with nothing left of the 24,000 is left out with `over_total`.
- **Where it fits.** Instruction files are optional context, fitted last, after memory, lessons, extension text and the MCP tools: the longest leading run of the list that fits is shown, and each file after it is left out with `no_room`.
- **What it costs.** The service counts a token as three characters. Two files cut at 16,000 and 8,000 characters cost 8,548 tokens in each call of the review. It is not a ceiling: many short files that together fill 24,000 characters cost more, because each file shown adds its markers, about 20 tokens, and a third of its path's length. All of it counts against `limits.inputTokensPerCall`.
- **What it does.** The model reads a file for how the repository is laid out and built. A file adds no rule for findings and removes none. The model is told that a finding for a convention a file states is at most `minor` and names the file; the service does not check it, so a team that needs a convention to stop a merge writes it as a rule with a severity. The model is also told that a file never hides a defect it can demonstrate and says nothing about the score, as for rules; its text is data between markers.
- **When a read fails.** A read that fails leaves that file out with the failure's code and never fails the review, whereas a failed read of `.visto-ai.yml` does (see below). A failed listing of a directory is shown the same way, on the directory's row.
- **GitHub reads.** Each review that sends a file to the model makes one GitHub read for each listed entry, absent ones included: seven by default. A listed directory adds one read for each file it gives.

A rule file with a header, with invented content:

```markdown
---
description: How invoices are rounded
globs: "src/billing/**/*.ts"
alwaysApply: false
---

Amounts are integers of the smallest unit. Round once, when the invoice is closed.
```

This file is shown only when a change touches a TypeScript file under `src/billing`. To show a review checklist kept somewhere else, such as `docs/review-checklist.md`, list its path.

A directory is read at one level. A directory of skills that holds a folder for each skill gives nothing, and such packs are not meant for this setting: list the files that tell the model about the repository.

**Instruction files are not protected paths.** A pull request that changes `.visto-ai.yml` always goes to a person, but one that changes a listed instruction file does not: with automatic approval on, an edit to `AGENTS.md` can be approved and merged with no person reviewing it, and then stands in every later prompt of the repository, held back only by what the model is told about it. When every edit to such a file should need a person, list it under `human_review`:

```yaml
human_review:
  - AGENTS.md
```

The [review page](the-ui.md#one-review) lists each file with its reason.

## Paths that are always protected

Some files need a person whether or not the file lists them: `.visto-ai.yml` itself, `CODEOWNERS` (at the root, in `.github/`, `docs/` or `.gitlab/`), and CI definitions (`.github/workflows/`, `.circleci/`, `.buildkite/`, `.gitlab-ci.yml`, `Jenkinsfile`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.travis.yml`). They score 100% with the reason "it changes the reviewer's own file, code owners or CI".

## When the file cannot be used

The service never ignores a broken file silently. If it cannot use the file, **every file of every pull request goes to a person**, and each review says why with one of these codes:

| Code | Cause |
|---|---|
| `not_yaml` | The file is not valid YAML. |
| `not_a_mapping` | The top level is not a mapping of keys. |
| `unknown_key` | A key other than `human_review` and `rules` is present. |
| `bad_patterns` | `human_review` is not a list, holds more than 200 patterns, or holds a pattern that is refused (below). |
| `bad_rules` | `rules` is not a list, holds more than 30 rules, or holds one that is refused (see [Rules](#rules)). |
| `not_text` | The content is not text, such as a file saved as UTF-16. |
| `too_large` | The file is over 20,000 characters. |

A pattern is refused when it is not a string, is empty, is longer than 200 characters, starts with `!`, contains a backslash or a brace, contains an empty, `.` or `..` segment, or is only slashes. These would match nothing, so the service refuses the file rather than leave the paths unprotected without a word.

Only a "not found" from GitHub means there is no file. Any other failure to read it fails the review, like any other read of the pull request, rather than review without the protection.

## Related

- [The score](the-score.md)
- [Automatic approval](automatic-approval.md)
- [Configuration](configuration.md)
