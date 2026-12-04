import { readFileSync } from 'node:fs';

let cached: string | null | undefined;

/** The version of the root package.json, read once; null when it cannot be read or is not 1 to 50 characters of letters, digits, dots, plus signs and hyphens. */
export function serviceVersion(): string | null {
  if (cached === undefined) {
    try {
      const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
      cached = typeof version === 'string' && /^[0-9A-Za-z.+-]{1,50}$/.test(version) ? version : null;
    } catch {
      cached = null;
    }
  }
  return cached;
}
