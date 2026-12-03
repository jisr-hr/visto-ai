import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { parseRepoFile } from '../../src/engine/score/floors.ts';

test('every example of the .visto-ai.yml guide is usable, and one shows each shape of a rule', () => {
  const guide = readFileSync(new URL('../../docs/guide/visto-ai-yml.md', import.meta.url), 'utf8');
  const examples = [...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((block) => block.startsWith('# .visto-ai.yml'));
  assert.ok(examples.length > 0);
  const rules = examples.flatMap((block) => {
    const parsed = parseRepoFile(block);
    assert.equal(parsed.invalid, null, block);
    return parsed.rules ?? [];
  });
  const bare = examples.some((block) => {
    const list = (parse(block) as { rules?: unknown }).rules;
    return Array.isArray(list) && list.some((entry) => typeof entry === 'string');
  });
  assert.ok(bare, 'a rule written as a bare sentence');
  assert.ok(rules.some((r) => r.paths !== null && r.severity !== 'minor'), 'a mapping rule with paths and severity');
  assert.ok(rules.some((r) => r.text.includes(': ')), 'a quoted sentence that holds ": "');
});
