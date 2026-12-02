import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo } from '../forge/git/testing.ts';
import { cleanText, configPathOf, main, parseCommand, parsePullRequestRef, USAGE, UsageError } from './main.ts';
import type { CliIo } from './main.ts';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CSI = String.fromCharCode(0x9b);
const DEL = String.fromCharCode(0x7f);

const CONFIG = 'model:\n  apiKey: { env: MODEL_KEY }\n  model: vendor/model-a\n';

interface Harness { io: CliIo; out: () => string; err: () => string; requests: string[]; home: string; done: () => void }

/** A temporary home, collected output, and a fetch that records each address and refuses. */
function harness(over: Partial<CliIo> = {}): Harness {
  const home = mkdtempSync(join(tmpdir(), 'visto-home-'));
  const out: string[] = [];
  const err: string[] = [];
  const requests: string[] = [];
  const io: CliIo = {
    env: { PATH: process.env.PATH, MODEL_KEY: 'key-1', GIT_CEILING_DIRECTORIES: tmpdir() },
    cwd: home,
    home,
    fetch: (async (url: string | URL | Request) => { requests.push(String(url)); throw new Error('no network'); }) as typeof fetch,
    sleep: async () => {},
    clock: () => new Date('2026-01-02T03:04:05Z'),
    out: (text) => { out.push(text); },
    err: (text) => { err.push(text); },
    ...over,
  };
  return { io, out: () => out.join(''), err: () => err.join(''), requests, home, done: () => { rmSync(home, { recursive: true, force: true }); } };
}
function writeConfig(home: string, text = CONFIG): void {
  mkdirSync(join(home, '.config', 'visto-ai'), { recursive: true });
  writeFileSync(join(home, '.config', 'visto-ai', 'config.yml'), text);
}
const usageError = (argv: string[], message: RegExp): void => {
  assert.throws(() => parseCommand(argv), (e: unknown) => e instanceof UsageError && message.test(e.message));
};

test('help is asked with no words, --help or -h', () => {
  for (const argv of [[], ['--help'], ['-h'], ['review', '--help'], ['review', '-h']]) assert.deepEqual(parseCommand(argv), { kind: 'help' }, argv.join(' '));
});

test('the two forms are parsed', () => {
  assert.deepEqual(parseCommand(['review', '--base', 'dev']), { kind: 'branch', base: 'dev', head: 'HEAD', config: null });
  assert.deepEqual(parseCommand(['review', '--base', 'origin/dev', '--head', 'feat/x', '--config', 'c.yml']), { kind: 'branch', base: 'origin/dev', head: 'feat/x', config: 'c.yml' });
  assert.deepEqual(parseCommand(['review', 'acme/shop#7', 'https://github.com/ACME/Shop/pull/7/files', 'acme/shop#8']), {
    kind: 'pulls', config: null,
    refs: [{ service: 'github', owner: 'acme', repo: 'shop', number: 7 }, { service: 'github', owner: 'acme', repo: 'shop', number: 8 }],
  });
});

test('usage errors', () => {
  usageError(['review'], /^give pull requests or --base$/);
  usageError(['review', 'acme/shop#7', '--base', 'dev'], /^give pull requests or --base, not both$/);
  usageError(['review', '--head', 'x'], /^--head needs --base$/);
  usageError(['review', '--base'], /^--base needs a value$/);
  usageError(['review', '--base', '--head'], /^--base needs a value$/);
  usageError(['review', '--color'], /^unknown option: --color$/);
  usageError(['lint'], /^unknown command: lint$/);
  usageError(['review', 'nope'], /^not a pull request: nope$/);
});

test('a pull request is owner/repo#n or its address on github.com', () => {
  const ref = { service: 'github', owner: 'acme', repo: 'shop', number: 7 };
  for (const text of ['acme/shop#7', 'https://github.com/acme/shop/pull/7', 'https://github.com/acme/shop/pull/7/files', 'https://github.com/acme/shop/pull/7?w=1', 'https://github.com/acme/shop/pull/7#top']) {
    assert.deepEqual(parsePullRequestRef(text), ref, text);
  }
  for (const text of ['acme/shop#0', 'acme/shop#07', 'acme#7', 'http://github.com/acme/shop/pull/7', 'https://example.com/acme/shop/pull/7', 'acme/sh op#7']) {
    assert.equal(parsePullRequestRef(text), null, text);
  }
});

test('cleanText removes the control characters but the newline and the tab', () => {
  assert.equal(cleanText(`a${ESC}[31mb${BEL}c\r\nd\te${CSI}f${DEL}g é 😀`), 'a[31mbc\nd\tefg é 😀');
});

test('the config is the one given, else the one in the home folder', () => {
  assert.equal(configPathOf('c.yml', '/h'), 'c.yml');
  assert.equal(configPathOf(null, '/h'), join('/h', '.config', 'visto-ai', 'config.yml'));
});

test('help prints the usage and ends with 0; a usage error prints it and ends with 2', async () => {
  const h = harness();
  try {
    assert.equal(await main(['--help'], h.io), 0);
    assert.equal(h.out(), USAGE);
    assert.equal(await main(['review'], h.io), 2);
    assert.equal(h.err(), `give pull requests or --base\n\n${USAGE}`);
  } finally {
    h.done();
  }
});

test('no config file ends with 2 and prints the smallest one that works', async () => {
  const h = harness();
  try {
    assert.equal(await main(['review', '--base', 'main'], h.io), 2);
    assert.match(h.err(), /^No config file at .*config\.yml\. Write one, or pass --config <file>\. The smallest that works:\n\n/);
    assert.match(h.err(), /apiKey: \{ env: OPENROUTER_API_KEY \}/);
    assert.equal(await main(['review', '--base', 'main', '--config', 'missing.yml'], h.io), 2);
    assert.match(h.err(), /No config file at .*missing\.yml\./);
  } finally {
    h.done();
  }
});

test('a config with a problem ends with 2, naming the problem and no value', async () => {
  const h = harness();
  try {
    writeConfig(h.home);
    h.io.env = { PATH: process.env.PATH };
    assert.equal(await main(['review', '--base', 'main'], h.io), 2);
    assert.match(h.err(), /^config: .*MODEL_KEY/m);
  } finally {
    h.done();
  }
});

test('the pull request form needs GITHUB_TOKEN, and nothing is asked without it', async () => {
  const h = harness();
  try {
    writeConfig(h.home);
    assert.equal(await main(['review', 'acme/shop#7'], h.io), 2);
    assert.equal(h.err(), 'GITHUB_TOKEN is not set. Set it to a token that can read the repository, for example GITHUB_TOKEN=$(gh auth token).\n');
    assert.deepEqual(h.requests, []);
  } finally {
    h.done();
  }
});

test('the branch form outside a repository, or with a ref that is not a commit, ends with 2', async () => {
  const h = harness();
  const r = makeRepo();
  try {
    writeConfig(h.home);
    assert.equal(await main(['review', '--base', 'main'], h.io), 2);
    assert.equal(h.err(), `${h.home} is not inside a git repository.\n`);
    r.write('a.txt', 'a\n');
    r.commit('chore: start');
    const inRepo = harness({ cwd: r.dir, home: h.home, env: { ...r.env, MODEL_KEY: 'key-1' } });
    assert.equal(await main(['review', '--base', 'nope'], inRepo.io), 2);
    assert.equal(inRepo.err(), '--base nope is not a commit.\n');
    assert.equal(await main(['review', '--base', 'main', '--head', 'nope'], inRepo.io), 2);
    assert.match(inRepo.err(), /--head nope is not a commit\.\n$/);
  } finally {
    r.done();
    h.done();
  }
});
