import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;

interface Step { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> }
interface Job { needs?: string | string[]; permissions?: Record<string, string>; steps: Step[] }
const workflow = (name: string): { permissions?: Record<string, string>; jobs: Record<string, Job> } =>
  parse(read(`.github/workflows/${name}`)) as { permissions?: Record<string, string>; jobs: Record<string, Job> };

test('the package can be published, with one command and only what it needs', () => {
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.name, 'visto-ai');
  assert.deepEqual(pkg.bin, { 'visto-ai': 'dist/cli/main.js' });
  assert.deepEqual(pkg.files, ['dist/', 'contract/*.md', 'NOTICE']);
  assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/visto-ai/visto-ai.git' });
  assert.equal(pkg.homepage, 'https://visto-ai.com');
  assert.match((pkg.scripts as Record<string, string>).prepack ?? '', /^npm run build$/);
});

test("the package has a description of its own, so npm does not take the README's first lines", () => {
  assert.equal(typeof pkg.description, 'string');
  assert.match(pkg.description as string, /^[^<>]{20,200}$/);
});

test('the build compiles the command into dist, with its imports rewritten', () => {
  const build = JSON.parse(read('tsconfig.build.json')) as { extends: string; include: unknown[]; files: string[]; compilerOptions: Record<string, unknown> };
  assert.equal(build.extends, './tsconfig.json');
  assert.deepEqual(build.include, []);
  assert.deepEqual(build.files, ['src/cli/main.ts']);
  assert.deepEqual(
    [build.compilerOptions.rootDir, build.compilerOptions.outDir, build.compilerOptions.noEmit, build.compilerOptions.rewriteRelativeImportExtensions],
    ['src', 'dist', false, true],
  );
  assert.ok(read('src/cli/main.ts').startsWith('#!/usr/bin/env node\n'));
});

test('the check builds the package, runs it and lists what it would hold, after the tests', () => {
  const runs = workflow('ci.yml').jobs.check!.steps.map((s) => s.run ?? '');
  const at = (line: string): number => runs.indexOf(line);
  assert.ok(at('npm test') >= 0);
  assert.ok(at('npm test') < at('npm run build'));
  assert.ok(at('npm run build') < at('node dist/cli/main.js --help'));
  assert.ok(at('node dist/cli/main.js --help') < at('npm pack --dry-run'));
});

test('each release publishes the package with npm trusted publishing, and nothing else waits on it', () => {
  const release = workflow('release.yml');
  assert.deepEqual(release.permissions, { contents: 'read' });
  const npm = release.jobs.npm!;
  assert.equal(npm.needs, 'tag');
  assert.deepEqual(npm.permissions, { contents: 'read', 'id-token': 'write' });
  const checkout = npm.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout?.with?.ref, '${{ needs.tag.outputs.tag }}');
  const setup = npm.steps.find((s) => s.uses?.startsWith('actions/setup-node@'));
  assert.equal(setup?.with?.['node-version'], '26');
  assert.equal(setup?.with?.['registry-url'], undefined);
  assert.deepEqual(npm.steps.filter((s) => s.run !== undefined).map((s) => s.run), ['npm --version', 'npm ci', 'npm publish --access public']);
  const text = JSON.stringify(npm);
  assert.doesNotMatch(text, /secrets\.|NODE_AUTH_TOKEN/);
  for (const step of npm.steps) assert.doesNotMatch(step.run ?? '', /\$\{\{/);
  assert.deepEqual(release.jobs['github-release']!.needs, ['tag', 'image']);
});
