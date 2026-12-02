#!/usr/bin/env node
// The visto-ai command: a review run on the person's own machine, printed and never posted.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConfigError, loadConfig } from '../config/load.ts';
import type { DeploymentConfig } from '../config/load.ts';
import { LocalGitError, openLocalBranch } from '../forge/git/local-source.ts';
import type { PullRequestRef } from '../forge/types.ts';

export const USAGE = `Usage:
  visto-ai review <pull request>...            Review open pull requests: owner/repo#123, or a pull request's URL.
  visto-ai review --base <ref> [--head <ref>]  Review a branch's commits against another branch, in this repository.

Options:
  --config <file>  The config file (default: ~/.config/visto-ai/config.yml).
  --head <ref>     The commit to review (default: HEAD).

The pull request form reads GitHub with GITHUB_TOKEN. Nothing is posted.
`;

const EXAMPLE = `model:
  apiKey: { env: OPENROUTER_API_KEY }
  model: vendor/model-a   # a model id your endpoint serves
`;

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
    config = loadConfig(path, io.env);
  } catch (error) {
    // Issues name keys and variables, never values.
    if (error instanceof ConfigError) for (const issue of error.issues) err(`config: ${issue}\n`);
    else err(`Cannot read the config file ${path}.\n`);
    return 2;
  }
  void config;

  if (command.kind === 'pulls') {
    if ((io.env.GITHUB_TOKEN ?? '') === '') {
      err('GITHUB_TOKEN is not set. Set it to a token that can read the repository, for example GITHUB_TOKEN=$(gh auth token).\n');
      return 2;
    }
    return 0;
  }

  try {
    await openLocalBranch({ cwd: io.cwd, base: command.base, head: command.head, env: io.env });
  } catch (error) {
    const refusal = error instanceof LocalGitError ? BRANCH_REFUSALS[error.message] : undefined;
    if (refusal === undefined) throw error;
    err(`${refusal({ base: command.base, head: command.head, cwd: io.cwd })}\n`);
    return 2;
  }
  return 0;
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
