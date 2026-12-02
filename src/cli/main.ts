#!/usr/bin/env node
// The visto-ai command: a review run on the person's own machine, printed and never posted.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConfigError, contractFile, parseDocument, readYaml, repoConfigFor } from '../config/load.ts';
import type { DeploymentConfig } from '../config/load.ts';
import { createModelClient } from '../engine/model/client.ts';
import { renderReview } from '../engine/render/body.ts';
import { review } from '../engine/review.ts';
import type { Span } from '../engine/score/types.ts';
import { createJevScorer } from '../engine/scorer/jev.ts';
import type { ReviewDeps, ReviewProgress } from '../engine/types.ts';
import { LocalGitError, openLocalBranch } from '../forge/git/local-source.ts';
import type { LocalBranch } from '../forge/git/local-source.ts';
import { createGithubPullRequestReader } from '../forge/github/access.ts';
import { githubLineUrl } from '../forge/github/links.ts';
import { createGithubReadSource } from '../forge/github/read-source.ts';
import type { ChangedFile, PullRequestInfo, PullRequestRef, Source } from '../forge/types.ts';

export const USAGE = `Usage:
  visto-ai review <pull request>...            Review open pull requests: owner/repo#123, or a pull request's URL.
  visto-ai review --base <ref> [--head <ref>]  Review a branch's commits against another branch, in this repository.

Options:
  --config <file>  The config file (default: ~/.config/visto-ai/config.yml).
  --head <ref>     The commit to review (default: HEAD).

The pull request form reads GitHub with GITHUB_TOKEN. Nothing is posted.
`;

const EXAMPLE = `model:
  apiKey: { env: OPENROUTER_API_KEY }   # or the key itself
  model: vendor/model-a   # a model id your endpoint serves
`;

/** The variables a key written in the file is handed to the loader by. */
const KEY_IN_FILE = { model: 'VISTO_AI_MODEL_KEY_IN_FILE', scorer: 'VISTO_AI_SCORER_KEY_IN_FILE' } as const;

const isMapping = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The config, read with the service's loader and its checks, but for one thing: this file stays on the machine, so
 * `model.apiKey` and `scorer.apiKey` may be the key itself, where the service only takes `{ env: NAME }`.
 * Every other secret is still named by a variable.
 */
export function parseCliConfig(text: string, env: Record<string, string | undefined>): DeploymentConfig {
  const doc = readYaml(text);
  if (!isMapping(doc)) return parseDocument(doc, env);
  const withRefs: Record<string, unknown> = { ...doc };
  const withKeys = { ...env };
  for (const block of ['model', 'scorer'] as const) {
    const value = doc[block];
    if (!isMapping(value) || typeof value.apiKey !== 'string' || value.apiKey === '') continue;
    withRefs[block] = { ...value, apiKey: { env: KEY_IN_FILE[block] } };
    withKeys[KEY_IN_FILE[block]] = value.apiKey;
  }
  return parseDocument(withRefs, withKeys);
}

export class UsageError extends Error {}

export type Command =
  | { kind: 'help' }
  | { kind: 'pulls'; refs: PullRequestRef[]; config: string | null }
  | { kind: 'branch'; base: string; head: string; config: string | null };

const OPTIONS = ['config', 'base', 'head'];

/** owner/repo#n, or https://github.com/owner/repo/pull/n with anything after a /, ? or #. null for anything else. */
export function parsePullRequestRef(text: string): PullRequestRef | null {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]{0,9})$/.exec(text)
    ?? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,9})(?:[/?#][^]*)?$/.exec(text);
  return m === null ? null : { service: 'github', owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

/** The command the words ask for. Throws a UsageError with a one-line message. */
export function parseCommand(argv: string[]): Command {
  const [first, ...rest] = argv;
  if (first === undefined || first === '--help' || first === '-h') return { kind: 'help' };
  if (first !== 'review') throw new UsageError(`unknown command: ${first}`);
  const options = new Map<string, string>();
  const refs: PullRequestRef[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    if (word === '--help' || word === '-h') return { kind: 'help' };
    if (word.startsWith('--')) {
      const name = word.slice(2);
      if (!OPTIONS.includes(name)) throw new UsageError(`unknown option: ${word}`);
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`);
      options.set(name, value);
      i += 1;
      continue;
    }
    const ref = parsePullRequestRef(word);
    if (ref === null) throw new UsageError(`not a pull request: ${word}`);
    // GitHub reads owner and repository names without regard to case.
    const key = `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(ref);
    }
  }
  const config = options.get('config') ?? null;
  const base = options.get('base');
  if (refs.length > 0 && base !== undefined) throw new UsageError('give pull requests or --base, not both');
  if (base === undefined && options.has('head')) throw new UsageError('--head needs --base');
  if (base !== undefined) return { kind: 'branch', base, head: options.get('head') ?? 'HEAD', config };
  if (refs.length === 0) throw new UsageError('give pull requests or --base');
  return { kind: 'pulls', refs, config };
}

/** The text without its C0 and C1 control characters, but the newline and the tab: nothing printed can drive a terminal. */
export function cleanText(text: string): string {
  return text.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, '');
}

/** The config file: the one given, else the one in the home folder. */
export function configPathOf(given: string | null, home: string): string {
  return given ?? join(home, '.config', 'visto-ai', 'config.yml');
}

export interface CliIo {
  env: Record<string, string | undefined>;
  cwd: string;
  home: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;   // what the model client waits with between tries
  clock: () => Date;
  out: (text: string) => void;
  err: (text: string) => void;
}

// A refusal before any review: the line for each code the branch form's reader may give at once.
const BRANCH_REFUSALS: Record<string, (c: { base: string; head: string; cwd: string }) => string> = {
  not_a_repository: (c) => `${c.cwd} is not inside a git repository.`,
  bad_base: (c) => `--base ${c.base} is not a commit.`,
  bad_head: (c) => `--head ${c.head} is not a commit.`,
  git_not_found: () => 'git was not found on PATH.',
};

const SHORT_CODE = /^[a-z][a-z0-9_]*$/;
const codeOf = (error: unknown): string => (error instanceof Error && SHORT_CODE.test(error.message) ? error.message : 'unexpected_error');

type LineUrl = ((file: { path: string; previousPath: string | null }, span: Span) => string) | null;
interface Target { label: string; info: PullRequestInfo; source: Source; lineUrl: LineUrl }
interface Printer { out: (text: string) => void; err: (text: string) => void }

// The review as the eval commands build it: no MCP server, memory, reused score or extension module.
function depsOf(config: DeploymentConfig, io: CliIo, source: Source, progress: (p: ReviewProgress) => void): ReviewDeps {
  const clients = { fetch: io.fetch, sleep: io.sleep };
  return {
    source,
    model: createModelClient(config.model, clients),
    contract: readFileSync(join(import.meta.dirname, '..', '..', 'contract', contractFile(config)), 'utf8'),
    clock: io.clock,
    token: () => randomBytes(8).toString('hex'),
    log: () => {},
    progress,
    ...(config.scorer === null ? {} : { scorer: createJevScorer(config.scorer, clients) }),
    ...(config.model.toolChoice === 'auto' ? { toolChoice: 'auto' as const } : {}),
  };
}

/** Reviews one target and prints it. `ok`: the review completed; `cost`: what its model calls cost. */
async function reviewOne(target: Target, config: DeploymentConfig, io: CliIo, print: Printer): Promise<{ ok: boolean; cost: number }> {
  const { label, info } = target;
  let files: ChangedFile[];
  try {
    files = await target.source.listFiles(info);
  } catch (error) {
    print.err(`${label} could not be read (${codeOf(error)}).\n`);
    return { ok: false, cost: 0 };
  }
  print.err(`${label}: ${files.length} changed file${files.length === 1 ? '' : 's'}\n`);
  if (files.length === 0) {
    print.out(`# ${label}\n\nNo changed files: nothing to review.\n\n`);
    return { ok: true, cost: 0 };
  }
  // The files are listed once: the engine is given the same list.
  const source: Source = { ...target.source, listFiles: () => Promise.resolve(files) };
  let ended = 0;
  const progress = (p: ReviewProgress): void => {
    if (p.ended <= ended) return;
    ended = p.ended;
    print.err(`${label}: batch ${p.ended} of ${p.batches} done\n`);
  };
  const input = {
    pullRequest: info,
    trigger: 'automatic' as const,
    repoConfig: repoConfigFor(config, `${info.ref.owner}/${info.ref.repo}`),
    limits: {
      inputTokensPerCall: config.limits.inputTokensPerCall, batchesPerReview: config.limits.batchesPerReview, modelTimeoutSeconds: config.model.timeoutSeconds,
    },
    asOf: io.clock(),
    earlier: null,
  };
  let result;
  try {
    result = await review(input, depsOf(config, io, source, progress));
  } catch (error) {
    print.err(`${label}: the review failed (${codeOf(error)}).\n`);
    return { ok: false, cost: 0 };
  }
  const { body } = renderReview(result, { trigger: 'automatic', requestedBy: null, lineUrl: target.lineUrl, inline: false });
  print.out(`# ${label}\n\n${body}\n\n`);
  if (result.status === 'failed') {
    print.err(`${label}: the review failed (${result.failure?.stage ?? 'unknown'}: ${result.failure?.code ?? 'unknown'}).\n`);
    return { ok: false, cost: result.usage.cost };
  }
  print.err(`${label}: cost ${result.usage.cost.toFixed(4)}, models ${result.models.length === 0 ? 'none' : result.models.join(', ')}\n`);
  return { ok: true, cost: result.usage.cost };
}

/** Runs the command; the exit code: 0 when every review completed, 1 when any failed, 2 for a usage or config error. */
export async function main(argv: string[], io: CliIo): Promise<number> {
  const out = (text: string): void => { io.out(cleanText(text)); };
  const err = (text: string): void => { io.err(cleanText(text)); };

  let command: Command;
  try {
    command = parseCommand(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (command.kind === 'help') {
    out(USAGE);
    return 0;
  }

  const path = resolve(io.cwd, configPathOf(command.config, io.home));
  if (!existsSync(path)) {
    err(`No config file at ${path}. Write one, or pass --config <file>. The smallest that works:\n\n${EXAMPLE}`);
    return 2;
  }
  let config: DeploymentConfig;
  try {
    config = parseCliConfig(readFileSync(path, 'utf8'), io.env);
  } catch (error) {
    // Issues name keys and variables, never values.
    if (error instanceof ConfigError) for (const issue of error.issues) err(`config: ${issue}\n`);
    else err(`Cannot read the config file ${path}.\n`);
    return 2;
  }

  const print: Printer = { out, err };
  let failed = false;
  let total = 0;
  const done = (r: { ok: boolean; cost: number }): void => {
    failed ||= !r.ok;
    total += r.cost;
  };

  if (command.kind === 'pulls') {
    const token = io.env.GITHUB_TOKEN ?? '';
    if (token === '') {
      err('GITHUB_TOKEN is not set. Set it to a token that can read the repository, for example GITHUB_TOKEN=$(gh auth token).\n');
      return 2;
    }
    const read = createGithubPullRequestReader({ token, fetch: io.fetch });
    const source = createGithubReadSource({ token, fetch: io.fetch });
    for (const ref of command.refs) {
      const label = `${ref.owner}/${ref.repo}#${ref.number}`;
      let live;
      try {
        live = await read(ref);
      } catch (error) {
        err(`${label} could not be read (${codeOf(error)}).\n`);
        failed = true;
        continue;
      }
      if (live === null) {
        err(`${label} was not found, or the token cannot read it.\n`);
        failed = true;
        continue;
      }
      if (live.state !== 'open') {
        err(`${label} is ${live.state}: only open pull requests are reviewed.\n`);
        failed = true;
        continue;
      }
      const info = live.info;
      done(await reviewOne({ label, info, source, lineUrl: (file, span) => githubLineUrl(info, file, span) }, config, io, print));
    }
  } else {
    let branch: LocalBranch;
    try {
      branch = await openLocalBranch({ cwd: io.cwd, base: command.base, head: command.head, env: io.env });
    } catch (error) {
      const code = error instanceof LocalGitError ? error.message : '';
      const refusal = BRANCH_REFUSALS[code];
      if (refusal !== undefined) {
        err(`${refusal({ base: command.base, head: command.head, cwd: io.cwd })}\n`);
        return 2;
      }
      if (code === 'no_merge_base') {
        err(`${command.base} and ${command.head} have no common commit. In a shallow clone, fetch more history (git fetch --unshallow) and try again.\n`);
      } else {
        err(`${command.head} against ${command.base} could not be read (${codeOf(error)}).\n`);
      }
      return 1;
    }
    if (branch.uncommitted === true) err('Uncommitted changes are not reviewed: only what is committed up to HEAD is.\n');
    done(await reviewOne({ label: `${branch.info.headBranch} against ${command.base}`, info: branch.info, source: branch.source, lineUrl: null }, config, io, print));
  }

  err(`Total cost: ${total.toFixed(4)}\n`);
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    home: homedir(),
    fetch: globalThis.fetch,
    sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
    clock: () => new Date(),
    out: (text) => { process.stdout.write(text); },
    err: (text) => { process.stderr.write(text); },
  });
}
