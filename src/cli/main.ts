#!/usr/bin/env node
// The visto-ai command: a review run on the person's own machine, printed and never posted, and the wizard that sets up the service.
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
import { realFlowIo } from '../forge/github/create-app.ts';
import { githubLineUrl } from '../forge/github/links.ts';
import { createGithubReadSource } from '../forge/github/read-source.ts';
import type { ChangedFile, PullRequestInfo, PullRequestRef, Source } from '../forge/types.ts';
import { runSetup } from './setup.ts';
import type { SetupIo } from './setup.ts';
import { startStatus } from './status.ts';
import type { Status } from './status.ts';
import { askLine, makeFolder, removeFolder, writeSetupFile } from './terminal.ts';

export const USAGE = `Usage:
  visto-ai review <pull request>...            Review open pull requests: owner/repo#123, or a pull request's URL.
  visto-ai review --base <ref> [--head <ref>]  Review a branch's commits against another branch, in this repository.
  visto-ai setup [--port <n>] [--host <addr>]  Create the GitHub App and write a folder that runs the service.

Options:
  --config <file>  The config file (default: ~/.config/visto-ai/config.yml).
  --head <ref>     The commit to review (default: HEAD).
  --port <n>       setup: the port of the page that sends the app to GitHub (default: one the system picks).
  --host <addr>    setup: the address that page listens at, 127.0.0.1 or 0.0.0.0 in a container (default: 127.0.0.1).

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
  | { kind: 'branch'; base: string; head: string; config: string | null }
  | { kind: 'setup'; port: number; host: string };

const OPTIONS = ['config', 'base', 'head'];
const SETUP_OPTIONS = ['port', 'host'];
const SETUP_HOSTS = ['127.0.0.1', '0.0.0.0'];

/** owner/repo#n, or https://github.com/owner/repo/pull/n with anything after a /, ? or #. null for anything else. */
export function parsePullRequestRef(text: string): PullRequestRef | null {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]{0,9})$/.exec(text)
    ?? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,9})(?:[/?#][^]*)?$/.exec(text);
  return m === null ? null : { service: 'github', owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

/** The setup command's words. Throws a UsageError with a one-line message. */
function parseSetup(rest: string[]): Command {
  const options = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const word = rest[i]!;
    if (word === '--help' || word === '-h') return { kind: 'help' };
    if (!word.startsWith('--')) throw new UsageError(`setup takes no words: ${word}`);
    const name = word.slice(2);
    if (!SETUP_OPTIONS.includes(name)) throw new UsageError(`unknown option: ${word}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value`);
    options.set(name, value);
    i += 1;
  }
  const portText = options.get('port');
  const port = portText === undefined ? 0 : Number(portText);
  if (portText !== undefined && (!/^[0-9]{1,5}$/.test(portText) || port < 1 || port > 65535)) throw new UsageError('--port takes a whole number from 1 to 65535');
  const host = options.get('host') ?? '127.0.0.1';
  if (!SETUP_HOSTS.includes(host)) throw new UsageError('--host takes 127.0.0.1 or 0.0.0.0');
  return { kind: 'setup', port, host };
}

/** The command the words ask for. Throws a UsageError with a one-line message. */
export function parseCommand(argv: string[]): Command {
  const [first, ...rest] = argv;
  if (first === undefined || first === '--help' || first === '-h') return { kind: 'help' };
  if (first === 'setup') return parseSetup(rest);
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
  terminal: boolean;                                      // stderr is a terminal: progress gets a spinner there
  every: (ms: number, tick: () => void) => () => void;    // calls tick every ms until the function it returns is called
  out: (text: string) => void;
  err: (text: string) => void;
  /** The setup wizard's machine, built only when setup is run. */
  setupIo: () => SetupIo;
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

/** Reviews one target and prints it, its progress told to `status`. `ok`: the review completed; `cost`: what its model calls cost. */
async function reviewOne(target: Target, config: DeploymentConfig, io: CliIo, out: (text: string) => void, status: Status): Promise<{ ok: boolean; cost: number }> {
  const { label, info } = target;
  let files: ChangedFile[];
  try {
    files = await target.source.listFiles(info);
  } catch (error) {
    status.say(`${label} could not be read (${codeOf(error)}).\n`);
    return { ok: false, cost: 0 };
  }
  status.say(`${label}: ${files.length} changed file${files.length === 1 ? '' : 's'}\n`);
  if (files.length === 0) {
    status.stop();
    out(`# ${label}\n\nNo changed files: nothing to review.\n\n`);
    return { ok: true, cost: 0 };
  }
  status.wait('reading files');
  // The files are listed once: the engine is given the same list.
  const source: Source = { ...target.source, listFiles: () => Promise.resolve(files) };
  // Told before the first batch is sent, then as each batch ends. The scorer, when there is one, is asked after the last.
  let sent = false;
  let ended = 0;
  const progress = (p: ReviewProgress): void => {
    if (!sent) {
      sent = true;
      status.say(`${label}: sending ${p.batches} batch${p.batches === 1 ? '' : 'es'} to ${config.model.model}\n`);
      status.wait('waiting on the model');
    }
    if (p.ended <= ended) return;
    ended = p.ended;
    status.say(`${label}: batch ${p.ended} of ${p.batches} done (${status.elapsed()})\n`);
    if (p.ended === p.batches && config.scorer !== null) {
      status.say(`${label}: scoring with ${config.scorer.model}\n`);
      status.wait('waiting on the scorer');
    }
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
    status.say(`${label}: the review failed (${codeOf(error)}).\n`);
    return { ok: false, cost: 0 };
  }
  // The spinner is erased before the review is printed: the two may share a terminal.
  status.stop();
  const { body } = renderReview(result, { trigger: 'automatic', requestedBy: null, lineUrl: target.lineUrl, inline: false });
  out(`# ${label}\n\n${body}\n\n`);
  if (result.status === 'failed') {
    status.say(`${label}: the review failed (${result.failure?.stage ?? 'unknown'}: ${result.failure?.code ?? 'unknown'}).\n`);
    return { ok: false, cost: result.usage.cost };
  }
  status.say(`${label}: done in ${status.elapsed()}, cost ${result.usage.cost.toFixed(4)}, models ${result.models.length === 0 ? 'none' : result.models.join(', ')}\n`);
  return { ok: true, cost: result.usage.cost };
}

/** Runs the setup wizard, every line and question it prints cleaned of control characters. An unexpected throw is one short line and exit 1. */
async function setup(at: { port: number; host: string }, machine: SetupIo): Promise<number> {
  const io: SetupIo = {
    ...machine,
    out: (line) => { machine.out(cleanText(line)); },
    ask: (question, opts) => machine.ask(cleanText(question), opts),
  };
  try {
    return await runSetup(at, io);
  } catch {
    io.out('failed: internal_error');
    return 1;
  }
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
  if (command.kind === 'setup') return setup({ port: command.port, host: command.host }, io.setupIo());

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

  let failed = false;
  let total = 0;
  const done = (r: { ok: boolean; cost: number }): void => {
    failed ||= !r.ok;
    total += r.cost;
  };
  // One status for each target, its clock started as the target is first read, and stopped however the target ends.
  const statusIo = { spinner: io.terminal && io.env.TERM !== 'dumb', every: io.every, clock: io.clock, write: err, control: io.err };
  const track = async (label: string, run: (status: Status) => Promise<{ ok: boolean; cost: number }>): Promise<void> => {
    const status = startStatus(label, statusIo);
    try {
      done(await run(status));
    } finally {
      status.stop();
    }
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
      await track(label, async (status) => {
        status.say(`${label}: reading the pull request\n`);
        status.wait('reading the pull request');
        let live;
        try {
          live = await read(ref);
        } catch (error) {
          status.say(`${label} could not be read (${codeOf(error)}).\n`);
          return { ok: false, cost: 0 };
        }
        if (live === null) {
          status.say(`${label} was not found, or the token cannot read it.\n`);
          return { ok: false, cost: 0 };
        }
        if (live.state !== 'open') {
          status.say(`${label} is ${live.state}: only open pull requests are reviewed.\n`);
          return { ok: false, cost: 0 };
        }
        const info = live.info;
        return reviewOne({ label, info, source, lineUrl: (file, span) => githubLineUrl(info, file, span) }, config, io, out, status);
      });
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
    const label = `${branch.info.headBranch} against ${command.base}`;
    await track(label, (status) => {
      status.wait('reading files');
      return reviewOne({ label, info: branch.info, source: branch.source, lineUrl: null }, config, io, out, status);
    });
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
    terminal: process.stderr.isTTY === true,   // undefined, not false, away from a terminal
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      timer.unref();   // a timer never keeps the command running
      return () => { clearInterval(timer); };
    },
    out: (text) => { process.stdout.write(text); },
    err: (text) => { process.stderr.write(text); },
    setupIo: () => ({
      ...realFlowIo(),
      cwd: process.cwd(),
      interactive: process.stdin.isTTY === true,   // undefined, not false, away from a terminal
      // Questions go to the standard error and the wizard's lines to the standard output; Ctrl-C at a question takes the signal's stop path.
      ask: (question, opts) => askLine(question, opts, {
        input: process.stdin,
        output: process.stderr,
        interrupt: () => { if (!process.emit('SIGINT', 'SIGINT')) process.exit(130); },
      }),
      makeFolder,
      writeFile: writeSetupFile,
      removeFolder,
    }),
  });
}
