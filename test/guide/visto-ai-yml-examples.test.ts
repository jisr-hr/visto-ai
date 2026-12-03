import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  assert.ok(rules.some((r) => r.paths === null && r.severity === 'minor'), 'a sentence rule');
  assert.ok(rules.some((r) => r.paths !== null && r.severity !== 'minor'), 'a mapping rule with paths and severity');
  assert.ok(rules.some((r) => r.text.includes(': ')), 'a quoted sentence that holds ": "');
});
