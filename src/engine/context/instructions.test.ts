import assert from 'node:assert/strict';
import test from 'node:test';
import { INSTRUCTION_FILES_TEXT, instructionsPart, readInstructions } from './instructions.ts';
import type { InstructionFile } from './instructions.ts';
import { wrapData } from './untrusted.ts';
import type { InstructionStatus, PullRequestInfo, Source } from '../types.ts';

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
  const { files, statuses, audit } = await readInstructions(counting, pr, paths, []);
  assert.deepEqual(reads, paths.map((path) => ({ path, options: { onlyFile: true } })));
  assert.equal(readsBeforeAnswer, 5);
  assert.deepEqual(statuses.map((s) => [s.path, s.status, s.code]), [
    ['AGENTS.md', 'ok', 'ok'], ['.cursorrules', 'ok', 'ok'], ['REVIEW.md', 'ok', 'ok'],
  ]);
  assert.deepEqual(files.map((f) => f.path), ['AGENTS.md', '.cursorrules', 'REVIEW.md']);
  assert.deepEqual(audit, []);
});

test('a file is cleaned, trimmed and cut at 16,000 characters and at what is left of 24,000, in list order', async () => {
  const { source } = stub({
    'AGENTS.md': `  ${'a'.repeat(41_300)}\n\n`,
    'CLAUDE.md': 'b'.repeat(6_214),
    'REVIEW.md': 'c'.repeat(5_000),
    'docs/LATE.md': 'd'.repeat(900),
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', 'docs/LATE.md'], []);
  assert.deepEqual(statuses, [
    { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 41_300, shown: 16_000 },
    { path: 'CLAUDE.md', status: 'ok', code: 'ok', chars: 6_214, shown: 6_214 },
    { path: 'REVIEW.md', status: 'ok', code: 'ok', chars: 5_000, shown: 1_786 },
    { path: 'docs/LATE.md', status: 'skipped', code: 'over_total', chars: 900, shown: 0 },
  ]);
  assert.deepEqual(files.map((f) => [f.path, f.chars, f.shown]), [['AGENTS.md', 41_300, 16_000], ['CLAUDE.md', 6_214, 6_214], ['REVIEW.md', 5_000, 1_786]]);
  assert.equal(files[0]!.text, `${'a'.repeat(16_000)} [cut]`);
  assert.equal(files[1]!.text, 'b'.repeat(6_214));
  assert.equal(files[2]!.text, `${'c'.repeat(1_786)} [cut]`);
  assert.deepEqual(audit, [{ stage: 'context', action: 'instruction_file_cut', subject: 'docs/LATE.md', reason: 'over_total' }]);
});

test('a directory through a source that cannot list, a text holding NUL, an empty file and a failed read each say why and never reject', async () => {
  const { source } = stub({
    docs: new Error('not_a_file'),
    'AGENTS.md': 'Run\u0000 npm test.',
    'CLAUDE.md': '  \u200b \n ',
    'REVIEW.md': new Error('github_502'),
    '.cursorrules': new TypeError('Cannot read properties of undefined'),
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['docs', 'AGENTS.md', 'CLAUDE.md', 'REVIEW.md', '.cursorrules'], []);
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
  const { statuses } = await readInstructions(source, pr, ['AGENTS.md'], []);
  assert.deepEqual(statuses, [{ path: 'AGENTS.md', status: 'error', code: 'source_error', chars: 0, shown: 0 }]);
});

test('CRLF and hidden characters are counted before the cut, and a cut never splits a surrogate pair', async () => {
  const { source } = stub({ 'AGENTS.md': 'a\r\nb\u202e', 'CLAUDE.md': `${'x'.repeat(15_999)}\ud83d\ude00` });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md'], []);
  assert.deepEqual(statuses[0], { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 3, shown: 3 });
  assert.equal(files[0]!.text, 'a\nb');
  assert.deepEqual(audit, [{ stage: 'context', action: 'control_characters_stripped', subject: 'AGENTS.md', reason: '1' }]);
  assert.deepEqual(statuses[1], { path: 'CLAUDE.md', status: 'ok', code: 'ok', chars: 16_001, shown: 15_999 });
  assert.equal(files[1]!.text, `${'x'.repeat(15_999)} [cut]`);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(files[1]!.text));
});

test('a file the cut would keep nothing of is over the total, and a later file still gets the room left', async () => {
  const { source } = stub({
    'AGENTS.md': 'a'.repeat(16_000),
    'CLAUDE.md': 'b'.repeat(7_999),
    'REVIEW.md': '\ud83d\ude00 smile',
    'docs/LAST.md': 'zebra',
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md', 'REVIEW.md', 'docs/LAST.md'], []);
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
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md', '.cursorrules', 'REVIEW.md'], []);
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
  assert.deepEqual(await readInstructions(source, pr, ['AGENTS.md'], []), { files: [], statuses: [], audit: [] });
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

// A source that answers entries: a string is a file, a list of names a directory, an Error a rejected read, absent is null.
// A directory asked as a file rejects not_a_file, as the GitHub reader does.
function entries(tree: Record<string, string | string[] | Error>): { source: Source; reads: string[] } {
  const reads: string[] = [];
  const source: Source = {
    listFiles: () => Promise.reject(new Error('not used')),
    getFileContent: () => Promise.reject(new Error('not used')),
    getDefaultBranchFile: async (_pr, path, options) => {
      reads.push(`file ${path} ${JSON.stringify(options)}`);
      await new Promise((resolve) => setImmediate(resolve));
      const at = tree[path];
      if (at instanceof Error) throw at;
      if (Array.isArray(at)) throw new Error('not_a_file');
      return at ?? null;
    },
    getDefaultBranchEntry: async (_pr, path) => {
      reads.push(`entry ${path}`);
      await new Promise((resolve) => setImmediate(resolve));
      const at = tree[path];
      if (at instanceof Error) throw at;
      if (Array.isArray(at)) return { kind: 'directory', files: at };
      return at === undefined ? null : { kind: 'file', text: at };
    },
  };
  return { source, reads };
}
const brief = (statuses: InstructionStatus[]): Array<[string, string, string]> => statuses.map((s) => [s.path, s.status, s.code]);

test('a file of 15,000 characters is shown whole; one of 20,000 is cut at 16,000, and the next gets what is left of 24,000', async () => {
  const whole = await readInstructions(entries({ 'AGENTS.md': 'a'.repeat(15_000) }).source, pr, ['AGENTS.md'], []);
  assert.deepEqual(whole.statuses, [{ path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 15_000, shown: 15_000 }]);
  assert.equal(whole.files[0]!.text, 'a'.repeat(15_000));
  const { source } = entries({ 'AGENTS.md': 'b'.repeat(20_000), 'CLAUDE.md': 'c'.repeat(15_000) });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', 'CLAUDE.md'], []);
  assert.deepEqual(statuses, [
    { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 20_000, shown: 16_000 },
    { path: 'CLAUDE.md', status: 'ok', code: 'ok', chars: 15_000, shown: 8_000 },
  ]);
  assert.equal(files[0]!.text, `${'b'.repeat(16_000)} [cut]`);
  assert.equal(files[1]!.text, `${'c'.repeat(8_000)} [cut]`);
  assert.deepEqual(audit, []);
});

test('a file that only imports another is import_only, and the path it names is not read; a sentence beside an import is shown', async () => {
  const { source, reads } = entries({
    'CLAUDE.md': '@AGENTS.md',
    'REVIEW.md': '\n\n  @AGENTS.md  \n\n',
    '.cursorrules': '@AGENTS.md\n\n@docs/STYLE.md\n',
    '.github/copilot-instructions.md': '@AGENTS.md\nRead it before you start.',
  });
  const paths = ['CLAUDE.md', 'REVIEW.md', '.cursorrules', '.github/copilot-instructions.md'];
  const { files, statuses, audit } = await readInstructions(source, pr, paths, []);
  assert.deepEqual(statuses, [
    { path: 'CLAUDE.md', status: 'skipped', code: 'import_only', chars: 10, shown: 0 },
    { path: 'REVIEW.md', status: 'skipped', code: 'import_only', chars: 10, shown: 0 },
    { path: '.cursorrules', status: 'skipped', code: 'import_only', chars: 26, shown: 0 },
    { path: '.github/copilot-instructions.md', status: 'ok', code: 'ok', chars: 36, shown: 36 },
  ]);
  assert.deepEqual(files.map((f) => f.text), ['@AGENTS.md\nRead it before you start.']);
  assert.deepEqual(audit, paths.slice(0, 3).map((path) => ({ stage: 'context', action: 'instruction_file_skipped', subject: path, reason: 'import_only' })));
  assert.deepEqual(reads, paths.map((path) => `entry ${path}`));
});

test('a directory gives its .md and .mdc files in code-unit order where it stood, and refused names are counted once', async () => {
  const { source, reads } = entries({
    'AGENTS.md': 'Run the tests.',
    '.cursor/rules': ['b-forms.mdc', 'a-api.mdc', 'Z-STYLE.MD', 'notes.txt', 'we`ird.md', '.env.md'],
    '.cursor/rules/b-forms.mdc': 'Forms validate on blur.',
    '.cursor/rules/a-api.mdc': 'Handlers return typed errors.',
    '.cursor/rules/Z-STYLE.MD': 'Keep modules small.',
    'REVIEW.md': 'Check the migrations.',
  });
  const { files, statuses, audit } = await readInstructions(source, pr, ['AGENTS.md', '.cursor/rules', 'REVIEW.md'], []);
  assert.deepEqual(brief(statuses), [
    ['AGENTS.md', 'ok', 'ok'],
    ['.cursor/rules/Z-STYLE.MD', 'ok', 'ok'], ['.cursor/rules/a-api.mdc', 'ok', 'ok'], ['.cursor/rules/b-forms.mdc', 'ok', 'ok'],
    ['REVIEW.md', 'ok', 'ok'],
  ]);
  assert.deepEqual(files.map((f) => f.path), statuses.map((s) => s.path));
  assert.deepEqual(audit, [{ stage: 'context', action: 'instruction_names_refused', subject: '.cursor/rules', reason: '2' }]);
  assert.deepEqual(reads.slice(3).sort(), ['.cursor/rules/Z-STYLE.MD', '.cursor/rules/a-api.mdc', '.cursor/rules/b-forms.mdc']
    .map((path) => `file ${path} {"onlyFile":true}`).sort());
  assert.deepEqual(reads.slice(0, 3).sort(), ['entry .cursor/rules', 'entry AGENTS.md', 'entry REVIEW.md']);
});

test('a directory with no usable file is no_files, a listing that fails is an error on the directory, and a file inside keeps its own failure', async () => {
  const { files, statuses, audit } = await readInstructions(entries({
    '.cursor/rules': [],
    '.claude/rules': ['README.txt', '.env.md'],
    'docs/rules': new Error('github_502'),
    'team/rules': ['one.md', 'two.md'],
    'team/rules/one.md': new Error('github_500'),
    'team/rules/two.md': '  ',
  }).source, pr, ['.cursor/rules', '.claude/rules', 'docs/rules', 'team/rules'], []);
  assert.deepEqual(files, []);
  assert.deepEqual(statuses, [
    { path: '.cursor/rules', status: 'empty', code: 'no_files', chars: 0, shown: 0 },
    { path: '.claude/rules', status: 'empty', code: 'no_files', chars: 0, shown: 0 },
    { path: 'docs/rules', status: 'error', code: 'github_502', chars: 0, shown: 0 },
    { path: 'team/rules/one.md', status: 'error', code: 'github_500', chars: 0, shown: 0 },
    { path: 'team/rules/two.md', status: 'empty', code: 'empty', chars: 0, shown: 0 },
  ]);
  assert.deepEqual(audit.map((e) => [e.action, e.subject, e.reason]), [
    ['instruction_file_skipped', '.cursor/rules', 'no_files'],
    ['instruction_names_refused', '.claude/rules', '1'],
    ['instruction_file_skipped', '.claude/rules', 'no_files'],
    ['instruction_file_failed', 'docs/rules', 'github_502'],
    ['instruction_file_failed', 'team/rules/one.md', 'github_500'],
    ['instruction_file_skipped', 'team/rules/two.md', 'empty'],
  ]);
});

test('a review reads at most 30 files: listed files first, then a directory as far as the count goes, which says over_count', async () => {
  const tree: Record<string, string | string[]> = {};
  const listed = Array.from({ length: 10 }, (_, i) => `docs/F${String(i).padStart(2, '0')}.md`);
  for (const path of listed) tree[path] = `Listed ${path}.`;
  const names = Array.from({ length: 25 }, (_, i) => `r${String(i).padStart(2, '0')}.md`);
  tree['.cursor/rules'] = names;
  for (const name of names) tree[`.cursor/rules/${name}`] = `Rule ${name}.`;
  const { source, reads } = entries(tree);
  const { files, statuses, audit } = await readInstructions(source, pr, [...listed.slice(0, 5), '.cursor/rules', ...listed.slice(5)], []);
  assert.equal(reads.length, 11 + 20);
  assert.deepEqual(brief(statuses), [
    ...listed.slice(0, 5).map((path) => [path, 'ok', 'ok']),
    ...names.slice(0, 20).map((name) => [`.cursor/rules/${name}`, 'ok', 'ok']),
    ['.cursor/rules', 'skipped', 'over_count'],
    ...listed.slice(5).map((path) => [path, 'ok', 'ok']),
  ]);
  assert.equal(files.length, 30);
  assert.deepEqual(audit, [{ stage: 'context', action: 'instruction_file_skipped', subject: '.cursor/rules', reason: 'over_count' }]);
});

test('a file named twice, the second time from a directory, is same_text', async () => {
  const { files, statuses } = await readInstructions(entries({
    'AGENTS.md': 'Use pnpm to install.',
    '.claude/rules': ['agents.md'],
    '.claude/rules/agents.md': '\nUse pnpm to install.\n',
  }).source, pr, ['AGENTS.md', '.claude/rules'], []);
  assert.deepEqual(statuses, [
    { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 20, shown: 20 },
    { path: '.claude/rules/agents.md', status: 'skipped', code: 'same_text', chars: 20, shown: 0 },
  ]);
  assert.equal(files.length, 1);
});

// What each header gives for a change that touches `changed`: the status, and the text shown.
async function headed(text: string, changed: string[]): Promise<{ status: [string, string, string]; shown: string | undefined; chars: number }> {
  const { files, statuses } = await readInstructions(entries({ '.cursor/rules': ['x.mdc'], '.cursor/rules/x.mdc': text }).source, pr, ['.cursor/rules'], changed);
  return { status: brief(statuses)[0]!, shown: files[0]?.text, chars: statuses[0]!.chars };
}

test('a header\'s globs, paths and applyTo decide which changes a file is for, and the header is never shown', async () => {
  const globs = '---\ndescription: Overlays\nglobs: "src/**/*{Modal,Drawer}*.{tsx,ts}, lib/**"\n---\n\nOverlays close on Escape.\n';
  assert.deepEqual(await headed(globs, ['src/ui/EditModal.tsx']), { status: ['.cursor/rules/x.mdc', 'ok', 'ok'], shown: 'Overlays close on Escape.', chars: 25 });
  assert.deepEqual((await headed(globs, ['src/ui/SideDrawer.ts'])).status[2], 'ok');
  assert.deepEqual((await headed(globs, ['lib/time/zone.ts'])).status[2], 'ok');
  assert.deepEqual(await headed(globs, ['src/ui/Button.tsx', 'src/ui/EditModal.css']), { status: ['.cursor/rules/x.mdc', 'skipped', 'no_match'], shown: undefined, chars: 25 });
  const paths = '---\npaths:\n  - db/**\n  - migrations\n---\nMigrations are reversible.';
  assert.equal((await headed(paths, ['app/migrations/0001_init.sql'])).status[2], 'ok');
  assert.equal((await headed(paths, ['db/schema.sql'])).status[2], 'ok');
  assert.equal((await headed(paths, ['app/models.py'])).status[2], 'no_match');
  const applyTo = '---\napplyTo: "**/*.py"\n---\nUse type hints.';
  assert.equal((await headed(applyTo, ['tools/run.py'])).status[2], 'ok');
  assert.equal((await headed(applyTo, ['tools/run.sh'])).status[2], 'no_match');
});

test('alwaysApply true makes a file for every change; a header that names no path is for every change too', async () => {
  assert.equal((await headed('---\nglobs: docs/**\nalwaysApply: true\n---\nWrite plain words.', ['src/a.ts'])).status[2], 'ok');
  assert.equal((await headed('---\nglobs: ["!x", "[y]"]\nalwaysApply: true\n---\nWrite plain words.', ['src/a.ts'])).status[2], 'ok');
  assert.equal((await headed('---\nglobs: docs/**\nalwaysApply: "true"\n---\nWrite plain words.', ['src/a.ts'])).status[2], 'no_match');
  assert.equal((await headed('---\ndescription: Style\nglobs:\nalwaysApply: false\n---\nWrite plain words.', ['src/a.ts'])).status[2], 'ok');
  assert.equal((await headed('---\nglobs: 7\n---\nWrite plain words.', ['src/a.ts'])).status[2], 'ok');
});

test('a pattern with a bracket, a backslash or a leading ! is dropped, and a file that keeps none, or has over 200, is bad_patterns', async () => {
  const bracket = '---\nglobs: ["src/[ab].ts", "src/c.ts"]\n---\nNotes.';
  assert.equal((await headed(bracket, ['src/a.ts'])).status[2], 'no_match');
  assert.equal((await headed(bracket, ['src/c.ts'])).status[2], 'ok');
  const unusable = '---\nglobs: ["!src/**", "src\\\\a.ts", "[x].ts", "{a", "./b", ""]\npaths: "  , ../c"\n---\nNotes.';
  assert.deepEqual(await headed(unusable, ['src/a.ts']), { status: ['.cursor/rules/x.mdc', 'skipped', 'bad_patterns'], shown: undefined, chars: 6 });
  // Eight groups of two make 256 patterns.
  const many = `---\nglobs: "${'{a,b}'.repeat(8)}"\n---\nNotes.`;
  assert.equal((await headed(many, ['ab'])).status[2], 'bad_patterns');
  assert.equal((await headed(`---\nglobs: "${'{a,b}'.repeat(7)}"\n---\nNotes.`, ['abababa'])).status[2], 'ok');
  const listed = `---\npaths: [${Array.from({ length: 201 }, (_, i) => `p${i}`).join(', ')}]\n---\nNotes.`;
  assert.equal((await headed(listed, ['p1'])).status[2], 'bad_patterns');
  const twice = `---\npaths: [${Array.from({ length: 200 }, () => 'p').join(', ')}]\n---\nNotes.`;
  assert.equal((await headed(twice, ['p'])).status[2], 'ok');
});

test('what is no header is shown whole: one closing past 4,000 characters, one that is no mapping, one the parser refuses', async () => {
  const long = `---\nnote: ${'v'.repeat(4_000)}\n---\nBody.`;
  assert.deepEqual(await headed(long, []), { status: ['.cursor/rules/x.mdc', 'ok', 'ok'], shown: long, chars: long.length });
  const prose = '---\nRead this before you start\n---\nBody.';
  assert.equal((await headed(prose, [])).shown, prose);
  const list = '---\n- a\n- b\n---\nBody.';
  assert.equal((await headed(list, [])).shown, list);
  const levels = ['a: &a ["x", "x", "x", "x", "x", "x", "x", "x", "x"]'];
  for (const name of 'bcdefghi') levels.push(`${name}: &${name} [${Array.from({ length: 9 }, () => `*${String.fromCharCode(name.charCodeAt(0) - 1)}`).join(', ')}]`);
  const bomb = `---\n${levels.join('\n')}\nglobs: never/**\n---\nBody.`;
  const started = Date.now();
  assert.equal((await headed(bomb, ['src/a.ts'])).shown, bomb);
  assert.ok(Date.now() - started < 2_000);
  const unclosed = '---\nglobs: src/**\nBody.';
  assert.equal((await headed(unclosed, [])).shown, unclosed);
});

test('a header with nothing after it is empty, and a pointer is told before the patterns', async () => {
  assert.deepEqual(await headed('---\nglobs: src/**\n---\n\n', ['src/a.ts']), { status: ['.cursor/rules/x.mdc', 'empty', 'empty'], shown: undefined, chars: 0 });
  assert.equal((await headed('---\nglobs: never/**\n---\n@AGENTS.md', ['src/a.ts'])).status[2], 'import_only');
  assert.equal((await headed('---\nglobs: ["!x"]\n---\n@AGENTS.md', ['src/a.ts'])).status[2], 'import_only');
});

test('a file for some paths is shown when a renamed file\'s old path matches, and one that is not uses none of the total', async () => {
  const { files, statuses, audit } = await readInstructions(entries({
    'AGENTS.md': '---\nglobs: legacy/**\n---\nOld code is frozen.',
    'REVIEW.md': `---\nglobs: other/**\n---\n${'r'.repeat(20_000)}`,
    'CLAUDE.md': 'd'.repeat(20_000),
  }).source, pr, ['AGENTS.md', 'REVIEW.md', 'CLAUDE.md'], ['web/new.ts', 'legacy/old.ts']);
  assert.deepEqual(statuses, [
    { path: 'AGENTS.md', status: 'ok', code: 'ok', chars: 19, shown: 19 },
    { path: 'REVIEW.md', status: 'skipped', code: 'no_match', chars: 20_000, shown: 0 },
    { path: 'CLAUDE.md', status: 'ok', code: 'ok', chars: 20_000, shown: 16_000 },
  ]);
  assert.equal(files[0]!.text, 'Old code is frozen.');
  assert.deepEqual(audit, [{ stage: 'context', action: 'instruction_file_skipped', subject: 'REVIEW.md', reason: 'no_match' }]);
});
