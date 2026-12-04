import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinFloor, floorFor, matchesPattern, parseRepoFile } from './floors.ts';

test('built-in floors', () => {
  for (const p of ['.visto-ai.yml', 'CODEOWNERS', 'docs/CODEOWNERS', '.github/workflows/ci.yml', '.circleci/config.yml', 'Jenkinsfile']) assert.equal(builtinFloor(p), true, p);
  for (const p of ['sub/.visto-ai.yml', 'src/CODEOWNERS', '.github/dependabot.yml', 'docs/Jenkinsfile.md']) assert.equal(builtinFloor(p), false, p);
});
test('patterns are normalised', () => {
  assert.deepEqual(parseRepoFile('human_review:\n  - db/migrate/\n  - " /app/**/policy.rb "\n'), { patterns: ['db/migrate', 'app/**/policy.rb'], invalid: null });
});
test('no file, an empty file and a file of comments have no patterns', () => {
  for (const t of [null, '', '# nothing yet\n']) assert.deepEqual(parseRepoFile(t), { patterns: [], invalid: null });
});
test('a file that cannot be used says why', () => {
  assert.equal(parseRepoFile('human_review: [unclosed').invalid, 'not_yaml');
  assert.equal(parseRepoFile('- a\n- b\n').invalid, 'not_a_mapping');
  assert.equal(parseRepoFile('human_review: [a]\nthreshold: 10\n').invalid, 'unknown_key');
  assert.equal(parseRepoFile('human_review: db/migrate\n').invalid, 'bad_patterns');
  assert.equal(parseRepoFile('human_review: [""]\n').invalid, 'bad_patterns');
  assert.equal(parseRepoFile('x'.repeat(20001)).invalid, 'too_large');
  assert.equal(parseRepoFile('h\u0000u\u0000m\u0000').invalid, 'not_text');
  assert.equal(parseRepoFile(`${'x'.repeat(20001)}\u0000`).invalid, 'too_large');
});
const floors = parseRepoFile('human_review:\n  - db/migrate/\n');
test('a file moved out of a protected path is still floored', () => {
  assert.equal(floorFor({ path: 'lib/old_migration.rb', previousPath: 'db/migrate/1_add.rb' }, floors), 'team_floor');
  assert.equal(floorFor({ path: 'db/migrate/2_drop.rb', previousPath: null }, floors), 'team_floor');
  assert.equal(floorFor({ path: 'lib/x.rb', previousPath: null }, floors), null);
});
test('a workflow moved elsewhere is still a built-in floor', () => assert.equal(floorFor({ path: 'old/ci.yml', previousPath: '.github/workflows/ci.yml' }, floors), 'builtin_floor'));
test('an unusable file floors every file', () => assert.equal(floorFor({ path: 'lib/x.rb', previousPath: null }, parseRepoFile('- a\n')), 'team_file_invalid'));

const team = (...p: string[]) => parseRepoFile(`human_review:\n${p.map((x) => `  - ${JSON.stringify(x)}\n`).join('')}`);
const floored = (pattern: string, path: string): boolean => floorFor({ path, previousPath: null }, team(pattern)) === 'team_floor';

test('patterns are stored in their normal form', () => {
  assert.deepEqual(team('*.sql', 'Dockerfile', '/Dockerfile').patterns, ['**/*.sql', '**/Dockerfile', 'Dockerfile']);
});
test('a directory pattern covers everything under it, dot-files included', () => {
  for (const p of ['db/migrate/1_add.rb', 'db/migrate/.keep', 'db/migrate/sub/x.rb']) assert.equal(floored('db/migrate/', p), true, p);
  for (const p of ['db/migrate_old/x.rb', 'lib/db/migrate/x.rb']) assert.equal(floored('db/migrate/', p), false, p);
});
test('a bare name matches at any depth', () => {
  for (const p of ['secrets/.env', 'config/secrets/a/b']) assert.equal(floored('secrets', p), true, p);
  assert.equal(floored('secrets', 'secrets.rb'), false);
  for (const p of ['a.sql', 'db/x/y.sql', '.hidden.sql']) assert.equal(floored('*.sql', p), true, p);
  assert.equal(floored('*.sql', 'a.sql.bak'), false);
});
test('a leading slash ties the pattern to the root', () => {
  assert.equal(floored('/Dockerfile', 'Dockerfile'), true);
  assert.equal(floored('/Dockerfile', 'docker/Dockerfile'), false);
  for (const p of ['Dockerfile', 'docker/Dockerfile']) assert.equal(floored('Dockerfile', p), true, p);
});
test('a double star spans directories and dot-directories', () => {
  for (const p of ['app/policy.rb', 'app/a/b/policy.rb', 'app/.x/policy.rb']) assert.equal(floored('app/**/policy.rb', p), true, p);
  assert.equal(floored('app/**/policy.rb', 'lib/policy.rb'), false);
});
test('a single star reaches dot-files and a directory pattern covers below it', () => {
  for (const p of ['config/.env', 'config/sub/x.yml']) assert.equal(floored('config/*', p), true, p);
});
test('a question mark is exactly one character', () => {
  assert.equal(floored('src/a?c.ts', 'src/abc.ts'), true);
  for (const p of ['src/ac.ts', 'src/a/c.ts']) assert.equal(floored('src/a?c.ts', p), false, p);
});
test('characters special in regular expressions match only themselves', () => {
  assert.equal(floored('a+b/(x).rb', 'a+b/(x).rb'), true);
  assert.equal(floored('a+b/(x).rb', 'aab/x.rb'), false);
  assert.equal(floored('a.b', 'axb'), false);
});
test('brackets are ordinary characters', () => {
  assert.equal(team('app/[id]/page.tsx').invalid, null);
  assert.equal(floored('app/[id]/page.tsx', 'app/[id]/page.tsx'), true);
  assert.equal(floored('app/[id]/page.tsx', 'app/i/page.tsx'), false);
});
test('matching is case-sensitive', () => assert.equal(matchesPattern('Db/x', '**/db'), false));
test('patterns that cannot be used make the file invalid', () => {
  for (const p of ['!db/schema.rb', '/', 'a//b', 'a'.repeat(201), '   ']) assert.equal(team(p).invalid, 'bad_patterns', p);
  for (const p of ['app/{models,policies}/**', './db/migrate/', 'db\\migrate', 'db/../secrets', 'a}b']) assert.equal(team(p).invalid, 'bad_patterns', p);
  assert.equal(team(...Array.from({ length: 201 }, (_, i) => `p${i}`)).invalid, 'bad_patterns');
  assert.equal(parseRepoFile('human_review: [1]\n').invalid, 'bad_patterns');
});
test('a key with no value has no patterns', () => assert.deepEqual(parseRepoFile('human_review:\n'), { patterns: [], invalid: null }));
test('many stars against a long segment finish quickly', () => {
  const started = Date.now();
  assert.equal(matchesPattern('a'.repeat(250), `${'a*'.repeat(100)}b`), false);
  assert.equal(matchesPattern('a'.repeat(250), '*'.repeat(100) + 'b'), false);
  assert.equal(Date.now() - started < 1000, true);
});

test('a repository file cannot set approval', () => {
  assert.deepEqual(parseRepoFile('score:\n  autoApprove: shadow\n'), { patterns: [], invalid: 'unknown_key' });
});

const fileOf41 = [
  'human_review:',
  '  - db/migrate/',
  'rules:',
  "  - Every new API endpoint checks the caller's tenant before it reads data.",
  '  - rule: "A migration that drops a column ships after a release that stops reading it."',
  '    paths: [db/migrate/]',
  '    severity: major',
  '',
].join('\n');
const rulesFile = (...entries: string[]) => `rules:\n${entries.map((e) => `  - ${e}\n`).join('')}`;
const badRules = { patterns: [], invalid: 'bad_rules' };

test('rules are read as sentences or mappings, with ids by their place', () => {
  assert.deepEqual(parseRepoFile(fileOf41), {
    patterns: ['db/migrate'],
    invalid: null,
    rules: [
      { id: 'R1', text: "Every new API endpoint checks the caller's tenant before it reads data.", paths: null, severity: 'minor' },
      { id: 'R2', text: 'A migration that drops a column ships after a release that stops reading it.', paths: ['db/migrate'], severity: 'major' },
    ],
  });
  const scoped = parseRepoFile('rules:\n  - rule: Keep the Dockerfile small and pinned.\n    paths: ["*.sql", /Dockerfile]\n');
  assert.deepEqual(scoped.rules?.[0]?.paths, ['**/*.sql', 'Dockerfile']);
  assert.equal(parseRepoFile('rules:\n  - "   Spaces around a sentence go.   "\n').rules?.[0]?.text, 'Spaces around a sentence go.');
});
test('no rules, null rules and an empty list hold no rules key', () => {
  assert.deepEqual(parseRepoFile('rules:\n'), { patterns: [], invalid: null });
  assert.deepEqual(parseRepoFile('rules: []\n'), { patterns: [], invalid: null });
  assert.deepEqual(parseRepoFile('human_review: [a]\nrules: []\n'), { patterns: ['**/a'], invalid: null });
});
test('every bad value of rules makes the file unusable as bad_rules', () => {
  const sentence = 'Every endpoint checks the tenant.';
  const bad: string[] = [
    'rules: text\n',
    `rules:\n${Array.from({ length: 31 }, () => `  - ${sentence}\n`).join('')}`,
    'rules: [1]\n',
    'rules: [[a, b]]\n',
    rulesFile('x'.repeat(9)),
    rulesFile('x'.repeat(501)),
    rulesFile('|-\n    first line is here\n    second line is here'),
    'rules:\n  - "a hidden\\u200bcharacter here"\n',
    'rules:\n  - "a joiner\\u034fcharacter here"\n',
    rulesFile(`rule: ${sentence}\n    scope: all`),
    rulesFile('paths: [a]'),
    rulesFile('rule: 5'),
    rulesFile(`rule: ${sentence}\n    paths: []`),
    rulesFile(`rule: ${sentence}\n    paths: [${Array.from({ length: 21 }, (_, i) => `p${i}`).join(', ')}]`),
    rulesFile(`rule: ${sentence}\n    paths: ['!x']`),
    rulesFile(`rule: ${sentence}\n    paths: ['a\`b']`),
    rulesFile(`rule: ${sentence}\n    paths: ["a\\u200bb"]`),
    rulesFile(`rule: ${sentence}\n    paths: ["a\\nb"]`),
    rulesFile(`rule: ${sentence}\n    paths: ["a\\u034fb"]`),
    rulesFile(`rule: ${sentence}\n    paths: [1]`),
    'rules:\n  - null\n',
    rulesFile('rule: null'),
    'rules:\n  - "a carriage return\\r\\nand a line feed"\n',
    rulesFile(`rule: ${sentence}\n    paths: db/`),
    rulesFile(`rule: ${sentence}\n    paths: null`),
    rulesFile(`rule: ${sentence}\n    severity: nit`),
    rulesFile(`rule: ${sentence}\n    severity: Major`),
    rulesFile(`rule: ${sentence}\n    severity: null`),
  ];
  for (const text of bad) assert.deepEqual(parseRepoFile(text), badRules, text);
});
test('exactly 30 rules, sentences of 10 and 500 characters and 20 patterns are accepted', () => {
  const thirty = parseRepoFile(`rules:\n${Array.from({ length: 30 }, (_, i) => `  - Rule number ${i} is here.\n`).join('')}`);
  assert.equal(thirty.rules?.length, 30);
  assert.equal(thirty.rules?.[29]?.id, 'R30');
  assert.equal(parseRepoFile(rulesFile('x'.repeat(10))).invalid, null);
  assert.equal(parseRepoFile(rulesFile('x'.repeat(500))).invalid, null);
  const patterns = Array.from({ length: 20 }, (_, i) => `p${i}`);
  const twenty = parseRepoFile(rulesFile(`rule: Twenty patterns are fine.\n    paths: [${patterns.join(', ')}]`));
  assert.equal(twenty.rules?.[0]?.paths?.length, 20);
});
test('rules whose sentences and patterns sum past 20,000 characters after aliases make the file bad_rules', () => {
  const sentence = 'x'.repeat(500);
  const pattern = (c: string) => c.repeat(200);
  const twenty = Array.from({ length: 20 }, () => pattern('p')).join(', ');
  const five = Array.from({ length: 5 }, () => pattern('q')).join(', ');
  const aliased = (extra: string) => [
    'rules:',
    `  - rule: &s ${sentence}`,
    `    paths: &p [${twenty}]`,
    '  - rule: *s',
    `    paths: [${five}]`,
    ...Array.from({ length: 28 }, (_, i) => (i === 0 && extra !== '' ? `  - rule: *s\n    paths: [${extra}]` : '  - *s')),
    '',
  ].join('\n');
  // 30 sentences of 500 and 25 patterns of 200: exactly 20,000.
  const atLimit = aliased('');
  assert.ok(atLimit.length < 20_000);
  assert.equal(parseRepoFile(atLimit).rules?.length, 30);
  const over = aliased('r');
  assert.ok(over.length < 20_000);
  assert.deepEqual(parseRepoFile(over), badRules);
  // One anchored sentence and one anchored list aliased 30 times.
  const many = ['rules:', `  - rule: &s ${sentence}`, `    paths: &p [${twenty}]`, ...Array.from({ length: 29 }, () => '  - { rule: *s, paths: *p }'), ''].join('\n');
  assert.ok(many.length < 20_000);
  assert.deepEqual(parseRepoFile(many), badRules);
});
test('a file of plain rules just under 20,000 characters is accepted', () => {
  const sentence = 'y'.repeat(500);
  const patterns = (n: number) => Array.from({ length: n }, (_, i) => `${String(i).padStart(2, '0')}${'d'.repeat(198)}`).join(', ');
  const text = [
    'rules:',
    `  - rule: ${sentence}`,
    `    paths: [${patterns(20)}]`,
    `  - rule: ${sentence}`,
    `    paths: [${patterns(3)}]`,
    ...Array.from({ length: 28 }, () => `  - ${sentence}`),
    '',
  ].join('\n');
  assert.ok(text.length < 20_000 && text.length > 19_800, String(text.length));
  const parsed = parseRepoFile(text);
  assert.equal(parsed.invalid, null);
  assert.equal(parsed.rules?.length, 30);
});
test('a bad human_review is named before bad rules', () => {
  assert.deepEqual(parseRepoFile('human_review: db/\nrules: text\n'), { patterns: [], invalid: 'bad_patterns' });
});
test('a sentence with ": " left unquoted is a mapping, and the file is refused', () => {
  assert.deepEqual(parseRepoFile('rules:\n  - Note: every endpoint checks the tenant.\n'), badRules);
  const quoted = parseRepoFile('rules:\n  - "Note: every endpoint checks the tenant."\n');
  assert.equal(quoted.rules?.length, 1);
  assert.equal(quoted.rules?.[0]?.text, 'Note: every endpoint checks the tenant.');
});
test('unknown_key is a key other than human_review and rules', () => {
  assert.equal(parseRepoFile('rules: [Every endpoint checks the tenant.]\n').invalid, null);
  assert.equal(parseRepoFile('instructionFiles: [AGENTS.md]\n').invalid, 'unknown_key');
  assert.equal(parseRepoFile('score: { autoApprove: true }\n').invalid, 'unknown_key');
  assert.deepEqual(parseRepoFile('rules:\n  - rule: Every endpoint checks the tenant.\n    autoApprove: true\n'), badRules);
});
test('rules change no floor', () => {
  const withRules = parseRepoFile(fileOf41);
  const alone = parseRepoFile('human_review:\n  - db/migrate/\n');
  for (const path of ['db/migrate/1.rb', 'lib/x.rb', '.github/workflows/ci.yml']) {
    const file = { path, previousPath: null };
    assert.equal(floorFor(file, withRules), floorFor(file, alone), path);
  }
});

test('a repository file the parser warns about writes no warning', () => {
  const warned: unknown[] = [];
  const emit = process.emitWarning;
  const log = console.warn;
  process.emitWarning = ((w: unknown) => { warned.push(w); }) as typeof process.emitWarning;
  console.warn = (...w: unknown[]) => { warned.push(w); };
  try {
    assert.deepEqual(parseRepoFile('human_review: !foo [db/]\n').invalid, null);
  } finally {
    process.emitWarning = emit;
    console.warn = log;
  }
  assert.deepEqual(warned, []);
});
