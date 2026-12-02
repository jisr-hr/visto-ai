import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { openLocalBranch } from './local-source.ts';
import { makeRepo } from './testing.ts';
import type { Repo } from './testing.ts';

interface Ids { m1: string; m2: string; f2: string }

/** main gets m1; feat/x gets two commits from m1; main then gets m2. feat/x is checked out at the end. */
async function withBranch(run: (r: Repo, ids: Ids) => Promise<void>): Promise<void> {
  const r = makeRepo();
  try {
    r.write('src/a.ts', 'export const a = 1;\n');
    const m1 = r.commit('chore: start');
    r.git('checkout', '-q', '-b', 'feat/x');
    r.write('src/a.ts', 'export const a = 2;\n');
    r.commit('feat: first');
    r.write('src/b.ts', 'export const b = 1;\n');
    const f2 = r.commit('feat: second\n\nWith a body.');
    r.git('checkout', '-q', 'main');
    r.write('README', 'readme\n');
    const m2 = r.commit('docs: readme');
    r.git('checkout', '-q', 'feat/x');
    await run(r, { m1, m2, f2 });
  } finally {
    r.done();
  }
}
const open = (r: Repo, base: string, head = 'HEAD', cwd = r.dir) => openLocalBranch({ cwd, base, head, env: r.env });

test('describes the branch against its base', async () => {
  await withBranch(async (r, { m1, f2 }) => {
    const { info } = await open(r, 'main');
    assert.deepEqual(info, {
      ref: { service: 'github', owner: 'local', repo: basename(r.dir), number: 0 },
      title: 'feat/x', description: 'feat: first\n\nfeat: second\n\nWith a body.', author: 'Dev One',
      baseBranch: 'main', headBranch: 'feat/x', baseSha: m1, headSha: f2, draft: false, localBranch: true,
    });
  });
});

test("a merge commit's message is left out, and a long description is cut at 8,000 characters", async () => {
  await withBranch(async (r) => {
    r.git('checkout', '-q', '-b', 'side');
    r.write('src/c.ts', 'export const c = 1;\n');
    r.commit('feat: side');
    r.git('checkout', '-q', 'feat/x');
    r.git('merge', '-q', '--no-ff', '--no-edit', 'side');
    const merged = (await open(r, 'main')).info.description;
    assert.match(merged, /feat: side/);
    assert.doesNotMatch(merged, /Merge branch/);
    r.write('src/d.ts', 'export const d = 1;\n');
    r.commit(`feat: long\n\n${'x'.repeat(9000)}`);
    assert.equal((await open(r, 'main')).info.description.length, 8000);
  });
});

test('a remote branch reads as its branch name', async () => {
  await withBranch(async (r, { m2 }) => {
    r.git('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
    r.git('update-ref', 'refs/remotes/origin/main', m2);
    const { info } = await open(r, 'origin/main');
    assert.deepEqual([info.baseBranch, info.ref.owner, info.ref.repo], ['main', 'acme', 'shop']);
  });
});

test("the repository is read from origin's address", async () => {
  await withBranch(async (r) => {
    const local = ['local', basename(r.dir)];
    assert.deepEqual([(await open(r, 'main')).info.ref.owner, (await open(r, 'main')).info.ref.repo], local);
    r.git('remote', 'add', 'origin', 'git@github.com:acme/shop.git');
    const scp = (await open(r, 'main')).info.ref;
    assert.deepEqual([scp.owner, scp.repo], ['acme', 'shop']);
    r.git('remote', 'set-url', 'origin', 'https://someone:pa55word-x@github.com/acme/shop.git');
    const withPassword = (await open(r, 'main')).info;
    assert.deepEqual([withPassword.ref.owner, withPassword.ref.repo], ['acme', 'shop']);
    assert.doesNotMatch(JSON.stringify(withPassword), /pa55word/);
    r.git('remote', 'set-url', 'origin', 'git@[::1]:acme/shop.git');
    const ipv6 = (await open(r, 'main')).info.ref;
    assert.deepEqual([ipv6.owner, ipv6.repo], ['acme', 'shop']);
    r.git('remote', 'set-url', 'origin', 'https://github.com/shop.git');
    const one = (await open(r, 'main')).info.ref;
    assert.deepEqual([one.owner, one.repo], local);
  });
});

test('a commit id or a tag as base is used as written, and a detached head is named by its short id', async () => {
  await withBranch(async (r, { m1, f2 }) => {
    assert.equal((await open(r, m1)).info.baseBranch, m1);
    r.git('tag', 'v1', m1);
    assert.equal((await open(r, 'v1')).info.baseBranch, 'v1');
    r.git('checkout', '-q', '--detach', f2);
    const { info } = await open(r, 'main');
    assert.equal(info.headBranch, r.git('rev-parse', '--short', f2));
    assert.equal(info.title, info.headBranch);
  });
});

test('a run from a subfolder gives the same result as from the top', async () => {
  await withBranch(async (r) => {
    assert.deepEqual((await open(r, 'main', 'HEAD', join(r.dir, 'src'))).info, (await open(r, 'main')).info);
  });
});

test('uncommitted changes are noticed, without writing the index', async () => {
  await withBranch(async (r) => {
    const index = join(r.dir, '.git', 'index');
    assert.equal((await open(r, 'main')).uncommitted, false);
    // A file whose time changed and whose content did not is what makes a plain `git status` rewrite the index.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(r.dir, 'src/a.ts'), later, later);
    const before = readFileSync(index);
    assert.equal((await open(r, 'main')).uncommitted, false);
    assert.deepEqual(readFileSync(index), before);
    r.write('src/a.ts', 'export const a = 3;\n');
    assert.equal((await open(r, 'main')).uncommitted, true);
    r.git('checkout', '-q', '--', 'src/a.ts');
    r.write('notes.txt', 'new\n');
    assert.equal((await open(r, 'main')).uncommitted, true);
    assert.equal((await open(r, 'main', 'feat/x')).uncommitted, null);
  });
});

test('the source reads the branch: its files, and the team file at the base tip', async () => {
  await withBranch(async (r) => {
    const { info, source } = await open(r, 'main');
    assert.deepEqual((await source.listFiles(info)).map((f) => f.path), ['src/a.ts', 'src/b.ts']);
    assert.equal(await source.getDefaultBranchFile(info, 'README'), 'readme\n');
  });
});

test("the repository's signature settings run no program and add nothing to the description", async () => {
  await withBranch(async (r) => {
    const marker = join(r.dir, '..', 'verified');
    const program = join(r.dir, '..', 'fake-gpg.sh');
    // Signs with a made-up signature; asked to verify, it leaves a marker and says something.
    writeFileSync(program, [
      '#!/bin/sh',
      'case "$*" in',
      '  *-bsau*) cat > /dev/null; echo "[GNUPG:] SIG_CREATED " >&2; printf -- "-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n" ;;',
      `  *) touch "${marker}"; echo "gpg: Good signature from SOMEONE"; echo "[GNUPG:] GOODSIG 0 SOMEONE" ;;`,
      'esac',
      '',
    ].join('\n'));
    chmodSync(program, 0o755);
    r.write('src/c.ts', 'export const c = 1;\n');
    r.git('add', '-A');
    r.git('-c', `gpg.program=${program}`, '-c', 'user.signingkey=k', 'commit', '-q', '-S', '-m', 'feat: signed');
    r.git('config', 'gpg.program', program);
    r.git('config', 'log.showSignature', 'true');
    const { info } = await open(r, 'main');
    assert.equal(info.description, 'feat: first\n\nfeat: second\n\nWith a body.\n\nfeat: signed');
    assert.equal(info.author, 'Dev One');
    assert.equal(existsSync(marker), false);
  });
});

test('refusals', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'visto-norepo-'));
  try {
    await assert.rejects(openLocalBranch({ cwd: empty, base: 'main', head: 'HEAD', env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: tmpdir() } }), /^LocalGitError: not_a_repository$/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  await withBranch(async (r) => {
    await assert.rejects(open(r, 'nope'), /^LocalGitError: bad_base$/);
    await assert.rejects(open(r, '--output=out.txt'), /^LocalGitError: bad_base$/);
    assert.equal(existsSync(join(r.dir, 'out.txt')), false);
    await assert.rejects(open(r, 'main', 'nope'), /^LocalGitError: bad_head$/);
    r.git('checkout', '-q', '--orphan', 'alone');
    r.git('rm', '-rq', '--cached', '.');
    mkdirSync(join(r.dir, 'other'), { recursive: true });
    r.write('other/x.txt', 'x\n');
    r.commit('chore: alone');
    await assert.rejects(open(r, 'main'), /^LocalGitError: no_merge_base$/);
  });
});
