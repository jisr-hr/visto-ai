import { parse } from 'yaml';
import { hasHidden } from '../context/untrusted.ts';
import type { Severity } from '../types.ts';

export const REPO_FILE = '.visto-ai.yml';

const MAX_FILE_CHARS = 20_000;
const MAX_PATTERNS = 200;
const MAX_PATTERN_CHARS = 200;

export const RULES_MAX = 30;
export const RULE_MIN_CHARS = 10;
export const RULE_CHARS = 500;
export const RULE_PATTERNS = 20;

/** One plain-language rule of the file. `paths` are normalised patterns; null means every file. */
export interface RepoRule { id: string; text: string; paths: string[] | null; severity: Severity }

/** `invalid` is a short code when the file cannot be used. `rules`: present only when the file is usable and holds a rule. */
export interface TeamFloors { patterns: string[]; invalid: string | null; rules?: RepoRule[] }

const unusable = (invalid: string): TeamFloors => ({ patterns: [], invalid });

export function parseRepoFile(text: string | null): TeamFloors {
  if (text === null) return { patterns: [], invalid: null };
  if (text.length > MAX_FILE_CHARS) return unusable('too_large');
  // A NUL byte means the file is not text, such as one saved as UTF-16.
  if (text.includes('\u0000')) return unusable('not_text');
  let doc: unknown;
  try {
    doc = parse(text, { logLevel: 'error' });
  } catch {
    return unusable('not_yaml');
  }
  if (doc === null || doc === undefined) return { patterns: [], invalid: null };
  if (typeof doc !== 'object' || Array.isArray(doc)) return unusable('not_a_mapping');
  const entries = Object.entries(doc);
  if (entries.some(([key]) => key !== 'human_review' && key !== 'rules')) return unusable('unknown_key');
  const record = doc as Record<string, unknown>;
  const list = record.human_review;
  const patterns: string[] = [];
  if (list !== undefined && list !== null) {
    if (!Array.isArray(list) || list.length > MAX_PATTERNS) return unusable('bad_patterns');
    for (const item of list) {
      const pattern = typeof item === 'string' ? normalisePattern(item) : null;
      if (pattern === null) return unusable('bad_patterns');
      patterns.push(pattern);
    }
  }
  const rules = parseRules(record.rules);
  if (rules === 'bad') return unusable('bad_rules');
  return rules.length === 0 ? { patterns, invalid: null } : { patterns, invalid: null, rules };
}

const hiddenOrIgnorable = (text: string): boolean => hasHidden(text) || /\p{Default_Ignorable_Code_Point}/u.test(text);

const badSentence = (text: string): boolean =>
  text.length < RULE_MIN_CHARS || text.length > RULE_CHARS || text.includes('\n') || hiddenOrIgnorable(text);

function parseRulePaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > RULE_PATTERNS) return null;
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('`') || item.includes('\n') || hiddenOrIgnorable(item)) return null;
    const pattern = normalisePattern(item);
    if (pattern === null) return null;
    paths.push(pattern);
  }
  return paths;
}

// 'bad' when the value of `rules` cannot be used; an absent, null or empty value holds no rule.
// The file's limit also holds for the rules as parsed: YAML aliases expand after the raw text's
// check, so the sentences and patterns are summed again here.
function parseRules(value: unknown): RepoRule[] | 'bad' {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > RULES_MAX) return 'bad';
  const rules: RepoRule[] = [];
  let chars = 0;
  for (const [index, entry] of value.entries()) {
    let sentence: unknown;
    let paths: string[] | null = null;
    let severity: Severity = 'minor';
    if (typeof entry === 'string') {
      sentence = entry;
    } else if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const mapping = entry as Record<string, unknown>;
      if (Object.keys(mapping).some((key) => key !== 'rule' && key !== 'paths' && key !== 'severity')) return 'bad';
      sentence = mapping.rule;
      if ('paths' in mapping) {
        paths = parseRulePaths(mapping.paths);
        if (paths === null) return 'bad';
        for (const item of mapping.paths as string[]) chars += item.length;
      }
      if ('severity' in mapping) {
        if (mapping.severity !== 'minor' && mapping.severity !== 'major' && mapping.severity !== 'blocker') return 'bad';
        severity = mapping.severity;
      }
    } else {
      return 'bad';
    }
    if (typeof sentence !== 'string') return 'bad';
    const text = sentence.trim();
    if (badSentence(text)) return 'bad';
    chars += text.length;
    if (chars > MAX_FILE_CHARS) return 'bad';
    rules.push({ id: `R${index + 1}`, text, paths, severity });
  }
  return rules;
}

// null when the entry cannot be used.
export function normalisePattern(entry: string): string | null {
  const trimmed = entry.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_PATTERN_CHARS || trimmed.startsWith('!')) return null;
  // The matcher knows no escapes, no alternatives and no relative segments: such a pattern would
  // match nothing and protect nothing without a word, so the file is refused instead.
  if (/[\\{}]/.test(trimmed) || trimmed.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  let pattern = trimmed.replace(/\/+$/, '');
  if (pattern === '') return null;
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  else if (!pattern.includes('/')) pattern = `**/${pattern}`;
  if (pattern.split('/').some((segment) => segment === '')) return null;
  return pattern;
}

// One path segment against one pattern segment: `*` is any run, `?` is one character.
// Two pointers with a single backtrack point, so a long run of stars cannot make it slow.
function matchesSegment(text: string, pattern: string): boolean {
  let t = 0;
  let p = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p;
      resume = t;
      p += 1;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (star >= 0) {
      p = star + 1;
      resume += 1;
      t = resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p += 1;
  return p === pattern.length;
}

/**
 * Whether a normalised pattern covers the path: the whole path, or a directory above it.
 * A segment of exactly `**` spans any number of directories. Not compiled to a regular
 * expression, because the path comes from a pull request.
 */
export function matchesPattern(filePath: string, pattern: string): boolean {
  const parts = pattern.split('/');
  const segments = filePath.split('/');
  // reach[j]: the pattern segments handled so far match the first j path segments.
  let reach: boolean[] = Array.from({ length: segments.length + 1 }, (_, j) => j === 0);
  for (const part of parts) {
    const next: boolean[] = new Array<boolean>(segments.length + 1).fill(false);
    for (let j = 0; j <= segments.length; j += 1) {
      if (part === '**') {
        next[j] = reach[j]! || (j > 0 && next[j - 1]!);
      } else if (j > 0 && reach[j - 1]! && matchesSegment(segments[j - 1]!, part)) {
        next[j] = true;
      }
    }
    reach = next;
  }
  return reach.some(Boolean);
}

const BUILTIN_FILES = new Set([
  REPO_FILE,
  'CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS', '.gitlab/CODEOWNERS',
  '.gitlab-ci.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', '.travis.yml',
]);
const BUILTIN_DIRECTORIES = ['.github/workflows/', '.circleci/', '.buildkite/'];

export function builtinFloor(filePath: string): boolean {
  return BUILTIN_FILES.has(filePath) || BUILTIN_DIRECTORIES.some((dir) => filePath.startsWith(dir));
}

export function floorFor(
  file: { path: string; previousPath: string | null },
  floors: TeamFloors,
): 'builtin_floor' | 'team_floor' | 'team_file_invalid' | null {
  // A file moved out of a protected path is still protected, so both names are checked.
  const names = file.previousPath === null ? [file.path] : [file.path, file.previousPath];
  if (names.some(builtinFloor)) return 'builtin_floor';
  if (floors.invalid !== null) return 'team_file_invalid';
  if (names.some((name) => floors.patterns.some((pattern) => matchesPattern(name, pattern)))) return 'team_floor';
  return null;
}
