import assert from 'node:assert/strict';
import test from 'node:test';
import { INSTRUCTION_FILES_TEXT, instructionsPart, readInstructions } from './instructions.ts';
import type { InstructionFile } from './instructions.ts';
import { wrapData } from './untrusted.ts';
import type { PullRequestInfo, Source } from '../types.ts';

const pr: PullRequestInfo = {
  ref: { service: 'github', owner: 'acme', repo: 'shop', number: 7 },
  title: 'Fix totals', description: '', author: 'dev-one',
  baseBranch: 'main', headBranch: 'fix-totals', baseSha: 'b', headSha: 'h', draft: false,
};

interface Read { path: string; options: { onlyFile?: boolean } | undefined }

// A source whose default branch answers from a map: a string is the file, an Error is a rejected read, absent is null.
function stub(files: Record<string, string | Error>): { source: Source; reads: Read[] } {
  const reads: Read[] = [];
  const source: Source = {
    listFiles: () => Promise.reject(new Error('not used')),
    getFileContent: () => Promise.reject(new Error('not used')),
    getDefaultBranchFile: async (_pr, path, options) => {
      reads.push({ path, options });
      await new Promise((resolve) => setImmediate(resolve));
      const file = files[path];
      if (file instanceof Error) throw file;
      return file ?? null;
    },
  };
  return { source, reads };
}

test('each listed file is read once, all at once, as a file only, and an absent one is not recorded', async () => {
  const { source, reads } = stub({ 'AGENTS.md': 'Run npm test.', '.cursorrules': 'Use tabs.', 'REVIEW.md': 'Check the migrations.' });
  let readsBeforeAnswer = -1;
  const counting: Source = {
    ...source,
    getDefaultBranchFile: (p, path, options) => {
      const read = source.getDefaultBranchFile(p, path, options);
      return read.then((text) => {
        if (readsBeforeAnswer === -1) readsBeforeAnswer = reads.length;
        return text;
      });
    },
  };
  const paths = ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md', 'REVIEW.md'];
  const { files, statuses, audit } = await readInstructions(counting, pr, paths);
  assert.deepEqual(reads, paths.map((path) => ({ path, options: { onlyFile: true } })));
  assert.equal(readsBeforeAnswer, 5);
  assert.deepEqual(statuses.map((s) => [s.path, s.status, s.code]), [
    ['AGENTS.md', 'ok', 'ok'], ['.cursorrules', 'ok', 'ok'], ['REVIEW.md', 'ok', 'ok'],
  ]);
  assert.deepEqual(files.map((f) => f.path), ['AGENTS.md', '.cursorrules', 'REVIEW.md']);
  assert.deepEqual(audit, []);
});

test('a file is cleaned, trimmed and cut at 8,000 characters and at what is left of 16,000, in list order', async () => {
  const { source } = stub({
    'AGENTS.md': `  ${'a'.repeat(41_300)}\n\n`,
    'CLAUDE.md': 'b'.repeat(6_214),
    'REVIEW.md': 'c'.repeat(5_000),
    'docs/LATE.md': 'd'.repeat(900),
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', 'docs/LATE.md']);
  assert.deepEqual(statuses, [
    { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 41_300, shown: 8_000 },
    { path: 'CLAUDE.md', status: 'ok', code: 'ok', chars: 6_214, shown: 6_214 },
    { path: 'REVIEW.md', status: 'ok', code: 'ok', chars: 5_000, shown: 1_786 },
    { path: 'docs/LATE.md', status: 'skipped', code: 'over_total', chars: 900, shown: 0 },
  ]);
  assert.deepEqual(files.map((f) => [f.path, f.chars, f.shown]), [['AGENTS.md', 41_300, 8_000], ['CLAUDE.md', 6_214, 6_214], ['REVIEW.md', 5_000, 1_786]]);
  assert.equal(files[0]!.text, `${'a'.repeat(8_000)} [cut]`);
  assert.equal(files[1]!.text, 'b'.repeat(6_214));
  assert.equal(files[2]!.text, `${'c'.repeat(1_786)} [cut]`);
  assert.deepEqual(audit, [{ stage: 'context', action: 'instruction_file_cut', subject: 'docs/LATE.md', reason: 'over_total' }]);
});

test('a directory, a text holding NUL, an empty file and a failed read each say why and never reject', async () => {
  const { source } = stub({
    docs: new Error('not_a_file'),
    'AGENTS.md': 'Run\u0000 npm test.',
    'CLAUDE.md': '  \u200b \n ',
    'REVIEW.md': new Error('github_502'),
    '.cursorrules': new TypeError('Cannot read properties of undefined'),
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['docs', 'AGENTS.md', 'CLAUDE.md', 'REVIEW.md', '.cursorrules']);
  assert.deepEqual(files, []);
  assert.deepEqual(statuses, [
    { path: 'docs', status: 'skipped', code: 'not_a_file', chars: 0, shown: 0 },
    { path: 'AGENTS.md', status: 'skipped', code: 'not_text', chars: 0, shown: 0 },
    { path: 'CLAUDE.md', status: 'empty', code: 'empty', chars: 0, shown: 0 },
    { path: 'REVIEW.md', status: 'error', code: 'github_502', chars: 0, shown: 0 },
    { path: '.cursorrules', status: 'error', code: 'source_error', chars: 0, shown: 0 },
  ]);
  assert.deepEqual(audit, [
    { stage: 'context', action: 'instruction_file_skipped', subject: 'docs', reason: 'not_a_file' },
    { stage: 'context', action: 'instruction_file_skipped', subject: 'AGENTS.md', reason: 'not_text' },
    { stage: 'context', action: 'control_characters_stripped', subject: 'CLAUDE.md', reason: '1' },
    { stage: 'context', action: 'instruction_file_skipped', subject: 'CLAUDE.md', reason: 'empty' },
    { stage: 'context', action: 'instruction_file_failed', subject: 'REVIEW.md', reason: 'github_502' },
    { stage: 'context', action: 'instruction_file_failed', subject: '.cursorrules', reason: 'source_error' },
  ]);
});

test('a read that throws before it returns a promise is a failed read too', async () => {
  const source: Source = {
    listFiles: () => Promise.reject(new Error('not used')),
    getFileContent: () => Promise.reject(new Error('not used')),
    getDefaultBranchFile: () => { throw new Error('Not A Short Code'); },
  };
  const { statuses } = await readInstructions(source, pr, ['AGENTS.md']);
  assert.deepEqual(statuses, [{ path: 'AGENTS.md', status: 'error', code: 'source_error', chars: 0, shown: 0 }]);
});

test('CRLF and hidden characters are counted before the cut, and a cut never splits a surrogate pair', async () => {
  const { source } = stub({ 'AGENTS.md': 'a\r\nb\u202e', 'CLAUDE.md': `${'x'.repeat(7_999)}\ud83d\ude00` });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md']);
  assert.deepEqual(statuses[0], { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 3, shown: 3 });
  assert.equal(files[0]!.text, 'a\nb');
  assert.deepEqual(audit, [{ stage: 'context', action: 'control_characters_stripped', subject: 'AGENTS.md', reason: '1' }]);
  assert.deepEqual(statuses[1], { path: 'CLAUDE.md', status: 'ok', code: 'ok', chars: 8_001, shown: 7_999 });
  assert.equal(files[1]!.text, `${'x'.repeat(7_999)} [cut]`);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(files[1]!.text));
});

test('a file the cut would keep nothing of is over the total, and a later file still gets the room left', async () => {
  const { source } = stub({
    'AGENTS.md': 'a'.repeat(8_000),
    'CLAUDE.md': 'b'.repeat(7_999),
    'REVIEW.md': '\ud83d\ude00 smile',
    'docs/LAST.md': 'zebra',
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', 'docs/LAST.md']);
  assert.deepEqual(statuses.slice(2), [
    { path: 'REVIEW.md', status: 'skipped', code: 'over_total', chars: 8, shown: 0 },
    { path: 'docs/LAST.md', status: 'ok', code: 'ok', chars: 5, shown: 1 },
  ]);
  assert.deepEqual(files.map((f) => f.path), ['AGENTS.md', 'CLAUDE.md', 'docs/LAST.md']);
  assert.equal(files[2]!.text, 'z [cut]');
  assert.deepEqual(audit, [{ stage: 'context', action: 'instruction_file_cut', subject: 'REVIEW.md', reason: 'over_total' }]);
});

test('a file whose cleaned text equals that of an earlier shown file is skipped as same_text and uses none of the total', async () => {
  const same = 'c'.repeat(7_000);
  const { source } = stub({
    'AGENTS.md': same,
    'CLAUDE.md': `\r\n  ${same}\u200b\n`,
    '.cursorrules': 'd'.repeat(8_000),
    'REVIEW.md': 'e'.repeat(500),
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md', '.cursorrules', 'REVIEW.md']);
  assert.deepEqual(files.map((f) => [f.path, f.shown]), [['AGENTS.md', 7_000], ['.cursorrules', 8_000], ['REVIEW.md', 500]]);
  assert.deepEqual(statuses, [
    { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 7_000, shown: 7_000 },
    { path: 'CLAUDE.md', status: 'skipped', code: 'same_text', chars: 7_000, shown: 0 },
    { path: '.cursorrules', status: 'ok', code: 'ok', chars: 8_000, shown: 8_000 },
    { path: 'REVIEW.md', status: 'ok', code: 'ok', chars: 500, shown: 500 },
  ]);
  assert.deepEqual(audit, [
    { stage: 'context', action: 'control_characters_stripped', subject: 'CLAUDE.md', reason: '1' },
    { stage: 'context', action: 'instruction_file_skipped', subject: 'CLAUDE.md', reason: 'same_text' },
  ]);
});

test('a reader that answers undefined against its type is read as absent', async () => {
  const source: Source = {
    listFiles: () => Promise.reject(new Error('not used')),
    getFileContent: () => Promise.reject(new Error('not used')),
    getDefaultBranchFile: () => Promise.resolve(undefined as unknown as null),
  };
  assert.deepEqual(await readInstructions(source, pr, ['AGENTS.md']), { files: [], statuses: [], audit: [] });
});

test('the part wraps each file with the token deleted under the fixed text, and is \'\' for none', () => {
  const files: InstructionFile[] = [
    { path: 'AGENTS.md', text: 'Run npm test. tok', chars: 17, shown: 17 },
    { path: '.github/copilot-instructions.md', text: 'Prefer small functions.', chars: 23, shown: 23 },
  ];
  const part = instructionsPart(files, 'tok');
  assert.equal(part, [
    INSTRUCTION_FILES_TEXT,
    '<<<data tok file AGENTS.md>>>\nRun npm test. \n<<<end tok>>>',
    '<<<data tok file .github/copilot-instructions.md>>>\nPrefer small functions.\n<<<end tok>>>',
  ].join('\n\n'));
  assert.equal(part, [INSTRUCTION_FILES_TEXT, ...files.map((f) => wrapData(`file ${f.path}`, f.text, 'tok'))].join('\n\n'));
  assert.equal(instructionsPart([], 'tok'), '');
});
