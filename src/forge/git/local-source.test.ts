import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { ChangedFile, PullRequestInfo } from '../types.ts';
import { createGit, createLocalSource } from './local-source.ts';
import { makeRepo } from './testing.ts';
import type { Repo } from './testing.ts';

const prOf = (baseSha: string, headSha: string): PullRequestInfo => ({
  ref: { service: 'github', owner: 'acme', repo: 'shop', number: 0 },
  title: 'feat/x', description: '', author: 'Dev One', baseBranch: 'main', headBranch: 'feat/x', baseSha, headSha, draft: false, localBranch: true,
});
const lines = (n: number, changed?: number): string =>
  Array.from({ length: n }, (_, i) => (i + 1 === changed ? `line ${i + 1} changed` : `line ${i + 1}`)).join('\n') + '\n';

/** A repository with a base commit made by `base` and a head commit made by `head`; `run` gets both ids. */
async function withRepo(base: (r: Repo) => void, head: (r: Repo) => void, run: (r: Repo, baseId: string, headId: string) => Promise<void>): Promise<void> {
  const r = makeRepo();
  try {
    base(r);
    const baseId = r.commit('base');
    head(r);
    const headId = r.commit('head');
    await run(r, baseId, headId);
  } finally {
    r.done();
  }
}
const byPath = (files: ChangedFile[], path: string): ChangedFile => {
  const f = files.find((x) => x.path === path);
  assert.ok(f, `no file ${path}`);
  return f;
};
const noForeignHeader = (files: ChangedFile[]): void => {
  for (const f of files) {
    for (const line of (f.patch ?? '').split('\n')) assert.doesNotMatch(line, /^(diff --git |--- a\/|\+\+\+ b\/)/, `${f.path}: ${line}`);
  }
};

test('lists added, modified, removed and renamed files with their patches', async () => {
  await withRepo((r) => {
    r.write('a.txt', lines(5));
    r.write('b.txt', lines(3));
    r.write('old.txt', lines(20));
  }, (r) => {
    r.write('a.txt', lines(5, 2));
    rmSync(join(r.dir, 'b.txt'));
    r.write('c.txt', 'one\ntwo\n');
    rmSync(join(r.dir, 'old.txt'));
    r.write('new.txt', lines(20));
  }, async (r, baseId, headId) => {
    const files = await createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId));
    assert.deepEqual(files.map((f) => [f.path, f.status, f.previousPath]).sort(), [
      ['a.txt', 'modified', null], ['b.txt', 'removed', null], ['c.txt', 'added', null], ['new.txt', 'renamed', 'old.txt'],
    ]);
    const a = byPath(files, 'a.txt');
    assert.match(a.patch ?? '', /^@@ -1,5 \+1,5 @@\n/);
    assert.deepEqual([a.additions, a.deletions], [1, 1]);
    assert.match(byPath(files, 'c.txt').patch ?? '', /^@@ -0,0 \+1,2 @@/);
    assert.deepEqual([byPath(files, 'b.txt').additions, byPath(files, 'b.txt').deletions], [0, 3]);
    assert.equal(byPath(files, 'new.txt').patch, null);
    noForeignHeader(files);
  });
});

test("a renamed and edited file's patch holds only the edit", async () => {
  await withRepo((r) => { r.write('src/old.ts', lines(30)); }, (r) => {
    rmSync(join(r.dir, 'src/old.ts'));
    r.write('src/new.ts', lines(30, 15));
  }, async (r, baseId, headId) => {
    const [file] = await createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId));
    assert.deepEqual([file?.path, file?.status, file?.previousPath], ['src/new.ts', 'renamed', 'src/old.ts']);
    const patch = (file?.patch ?? '').split('\n');
    assert.deepEqual([patch.filter((l) => l.startsWith('-')), patch.filter((l) => l.startsWith('+'))], [['-line 15'], ['+line 15 changed']]);
  });
});

test('a type change reads as modified, with no patch', async () => {
  await withRepo((r) => { r.write('t.txt', 'plain\n'); }, (r) => {
    rmSync(join(r.dir, 't.txt'));
    symlinkSync('target.txt', join(r.dir, 't.txt'));
  }, async (r, baseId, headId) => {
    const source = createLocalSource(createGit(r.dir, r.env), baseId);
    const pr = prOf(baseId, headId);
    const [file] = await source.listFiles(pr);
    assert.deepEqual([file?.path, file?.status, file?.patch], ['t.txt', 'modified', null]);
    assert.equal(await source.getFileContent(pr, 't.txt', headId), 'target.txt');
  });
});

test("a file never takes the hunk of a file under a folder of the same name", async () => {
  await withRepo((r) => { r.write('a/x.txt', 'inside\n'); }, (r) => {
    rmSync(join(r.dir, 'a'), { recursive: true });
    r.write('a', '');
  }, async (r, baseId, headId) => {
    const files = await createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId));
    assert.deepEqual([byPath(files, 'a').status, byPath(files, 'a').patch], ['added', null]);
    assert.match(byPath(files, 'a/x.txt').patch ?? '', /^@@ -1 \+0,0 @@\n-inside$/);
  });
});

test('a binary file has no patch', async () => {
  await withRepo((r) => { r.write('img.bin', Buffer.from([1, 0, 2, 0])); }, (r) => {
    r.write('img.bin', Buffer.from([1, 0, 3, 0]));
  }, async (r, baseId, headId) => {
    const [file] = await createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId));
    assert.deepEqual([file?.status, file?.patch, file?.additions, file?.deletions], ['modified', null, 0, 0]);
  });
});

test("the repository's own diff settings change nothing", async () => {
  await withRepo((r) => {
    r.write('a.txt', 'one\n\ntwo\nthree\nfour\n');
    r.write('b.txt', lines(40));
  }, (r) => {
    r.write('a.txt', 'one\n\ntwo\nthree\nfour changed\n');
    r.write('b.txt', lines(40, 20));
  }, async (r, baseId, headId) => {
    const read = () => createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId));
    const plain = await read();
    const marker = join(r.dir, '..', 'external-ran');
    const script = join(r.dir, '..', 'external.sh');
    r.write('../external.sh', `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(script, 0o755);
    for (const [key, value] of [['diff.suppressBlankEmpty', 'true'], ['diff.context', '10'], ['diff.noprefix', 'true'], ['color.ui', 'always'], ['diff.external', script], ['diff.renames', 'false']]) {
      r.git('config', key!, value!);
    }
    const configured = await read();
    assert.deepEqual(configured, plain);
    assert.ok((byPath(plain, 'a.txt').patch ?? '').split('\n').includes(' '), 'a blank context line is a single space');
    assert.match(byPath(plain, 'b.txt').patch ?? '', /^@@ -17,7 \+17,7 @@/);
    assert.equal(existsSync(marker), false);
  });
});

test('a path outside ASCII is listed as it is', async () => {
  await withRepo((r) => { r.write('README', 'x\n'); }, (r) => { r.write('café/menu.ts', 'export const a = 1;\n'); }, async (r, baseId, headId) => {
    const files = await createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId));
    assert.deepEqual(files.map((f) => f.path), ['café/menu.ts']);
  });
});

test('more than 3,000 files is too_many_files', async () => {
  await withRepo((r) => { r.write('README', 'x\n'); }, (r) => {
    for (let i = 0; i < 3001; i += 1) r.write(`many/${i}.txt`, `${i}\n`);
  }, async (r, baseId, headId) => {
    await assert.rejects(createLocalSource(createGit(r.dir, r.env), baseId).listFiles(prOf(baseId, headId)), /^Error: too_many_files$/);
  });
});

test('contents are read at the commit asked, and what cannot be shown is null', async () => {
  await withRepo((r) => {
    r.write('a.txt', 'at base\n');
    r.write('dir/inner.txt', 'x\n');
    r.write('nul.txt', Buffer.from([0x61, 0x00, 0x62]));
    r.write('big.txt', 'a'.repeat(2_000_001));
  }, (r) => { r.write('a.txt', 'at head\n'); }, async (r, baseId, headId) => {
    const source = createLocalSource(createGit(r.dir, r.env), baseId);
    const pr = prOf(baseId, headId);
    assert.equal(await source.getFileContent(pr, 'a.txt', baseId), 'at base\n');
    assert.equal(await source.getFileContent(pr, 'a.txt', headId), 'at head\n');
    assert.equal(await source.getFileContent(pr, 'missing.txt', headId), null);
    assert.equal(await source.getFileContent(pr, 'dir', headId), null);
    assert.equal(await source.getFileContent(pr, 'nul.txt', headId), null);
    assert.equal(await source.getFileContent(pr, 'big.txt', headId), null);
    await assert.rejects(source.getFileContent(pr, 'a/../b', headId), /^LocalGitError: bad_path$/);
  });
});

test('the team file is read at the base, not the head', async () => {
  await withRepo((r) => { r.write('.visto-ai.yml', 'always: [a]\n'); }, (r) => { r.write('.visto-ai.yml', 'always: [b]\n'); }, async (r, baseId, headId) => {
    const source = createLocalSource(createGit(r.dir, r.env), baseId);
    assert.equal(await source.getDefaultBranchFile(prOf(baseId, headId), '.visto-ai.yml'), 'always: [a]\n');
  });
});

test('a team file that is absent is null; a binary or long one is text; a folder fails', async () => {
  await withRepo((r) => {
    r.write('bin/.visto-ai.yml', Buffer.from([0x61, 0x00, 0x62]));
    r.write('long/.visto-ai.yml', 'b'.repeat(2_000_001));
    mkdirSync(join(r.dir, 'dir/.visto-ai.yml'), { recursive: true });
    r.write('dir/.visto-ai.yml/inner', 'x\n');
  }, (r) => { r.write('README', 'x\n'); }, async (r, baseId, headId) => {
    const source = createLocalSource(createGit(r.dir, r.env), baseId);
    const pr = prOf(baseId, headId);
    assert.equal(await source.getDefaultBranchFile(pr, '.visto-ai.yml'), null);
    assert.equal(await source.getDefaultBranchFile(pr, 'bin/.visto-ai.yml'), 'a\u0000b');
    assert.equal((await source.getDefaultBranchFile(pr, 'long/.visto-ai.yml'))?.length, 2_000_000);
    await assert.rejects(source.getDefaultBranchFile(pr, 'dir/.visto-ai.yml'), /^LocalGitError: team_file_unreadable$/);
  });
});

test('a default branch entry is a blob\'s text, a tree\'s files that are not links, null when absent, and refuses anything else', async () => {
  await withRepo((r) => {
    r.write('AGENTS.md', 'Run the tests.\n');
    r.write('long.md', 'c'.repeat(2_000_001));
    r.write('.cursor/rules/forms.mdc', 'Forms.\n');
    r.write('.cursor/rules/Shared.md', 'Shared.\n');
    r.write('.cursor/rules/nested/deep.md', 'Deep.\n');
    symlinkSync('forms.mdc', join(r.dir, '.cursor/rules/linked.mdc'));
    symlinkSync('nested', join(r.dir, '.cursor/rules/linked-dir'));
    r.write('bin.md', Buffer.from([0x61, 0x00, 0x62]));
    r.write('README', 'x\n');
    // A repository inside the work tree is added as a submodule's entry.
    r.write('vendor-kit/kit.md', 'Kit.\n');
    r.git('-C', 'vendor-kit', 'init', '-q', '-b', 'main');
    r.git('-C', 'vendor-kit', 'add', '-A');
    r.git('-C', 'vendor-kit', 'commit', '-q', '--no-verify', '-m', 'kit');
    r.git('add', '--no-warn-embedded-repo', 'vendor-kit');
  }, (r) => { r.write('.cursor/rules/late.md', 'Late.\n'); }, async (r, baseId, headId) => {
    const source = createLocalSource(createGit(r.dir, r.env), baseId);
    const pr = prOf(baseId, headId);
    assert.deepEqual(await source.getDefaultBranchEntry!(pr, 'AGENTS.md'), { kind: 'file', text: 'Run the tests.\n' });
    assert.deepEqual(await source.getDefaultBranchEntry!(pr, 'bin.md'), { kind: 'file', text: 'a\u0000b' });
    const long = await source.getDefaultBranchEntry!(pr, 'long.md');
    assert.equal(long?.kind === 'file' ? long.text.length : -1, 2_000_000);
    const listed = await source.getDefaultBranchEntry!(pr, '.cursor/rules');
    assert.deepEqual(listed?.kind === 'directory' ? [...listed.files].sort() : listed, ['Shared.md', 'forms.mdc']);
    assert.equal(await source.getDefaultBranchEntry!(pr, '.claude/rules'), null);
    await assert.rejects(source.getDefaultBranchEntry!(pr, 'vendor-kit'), /^LocalGitError: team_file_unreadable$/);
    await assert.rejects(source.getDefaultBranchEntry!(pr, 'a/../b'), /^LocalGitError: bad_path$/);
    // The file reader is unchanged: a directory still fails there.
    await assert.rejects(source.getDefaultBranchFile(pr, '.cursor/rules'), /^LocalGitError: team_file_unreadable$/);
  });
});

test('a default branch entry that is itself a link is absent, and the file reader still reads the link as before', async () => {
  await withRepo((r) => {
    r.write('AGENTS.md', 'Run the tests.\n');
    r.write('.cursor/rules/forms.mdc', 'Forms.\n');
    symlinkSync('AGENTS.md', join(r.dir, 'CLAUDE.md'));
    mkdirSync(join(r.dir, '.claude'));
    symlinkSync('../.cursor/rules', join(r.dir, '.claude/rules'));
  }, (r) => { r.write('README', 'x\n'); }, async (r, baseId, headId) => {
    const source = createLocalSource(createGit(r.dir, r.env), baseId);
    const pr = prOf(baseId, headId);
    assert.equal(await source.getDefaultBranchEntry!(pr, 'CLAUDE.md'), null);
    assert.equal(await source.getDefaultBranchEntry!(pr, '.claude/rules'), null);
    assert.deepEqual(await source.getDefaultBranchEntry!(pr, '.cursor/rules'), { kind: 'directory', files: ['forms.mdc'] });
    assert.equal(await source.getDefaultBranchFile(pr, 'CLAUDE.md'), 'AGENTS.md');
  });
});
