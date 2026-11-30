import type { WriteAccess } from '../types.ts';
import type { AppAuth } from './app-auth.ts';
import { createGithubHttp, isObject, jsonOf } from './http.ts';

/** How long an answer is kept, so a change of someone's access shows within this time. A failure is never kept. */
export const WRITE_ACCESS_KEEP_MS = 10 * 60_000;
/** The most answers kept at once; past it the oldest goes. */
export const WRITE_ACCESS_KEPT = 1000;
/**
 * How long one request to GitHub may take, under the service's longer limit for every GitHub call. The webhook waits about as long
 * for the answer, so a request that outlived it would only hold a connection for no one.
 */
export const WRITE_ACCESS_CALL_MS = 5_000;

// Looser than GitHub's own rule for a login (letters, digits and hyphens, at most 39) on purpose: an Enterprise Managed User's
// login adds `_shortcode` and can be longer. A login outside the pattern is not asked and reads as no access; one inside it that
// GitHub does not know is answered 404, which reads the same.
const LOGIN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * Whether a person may write to a repository, by GitHub's permission of that login on it, read with the installation's token.
 * GitHub's `permission` field gives only the base roles admin, write, read and none: it reports the maintain role as write and
 * triage as read (the role itself is in `role_name`), so admin or write is exactly "write or more". A 404, for a login GitHub does
 * not know, is false. Each answer is kept for WRITE_ACCESS_KEEP_MS by installation, repository and login, in any letter case.
 * Rejects with a short code: `github_<status>`, `github_network` or `github_bad_response`.
 */
export function createGithubWriteAccess(opts: {
  auth: AppAuth; fetch: typeof fetch; clock: () => Date; apiBase?: string;
  callMs?: number;   // absent reads as WRITE_ACCESS_CALL_MS
}): WriteAccess {
  const kept = new Map<string, { access: boolean; until: number }>();
  // Each request is cut at its own limit: an abort reads as a network failure, which the HTTP helper tries once more.
  const limited: typeof fetch = (input, init) => {
    const limit = AbortSignal.timeout(opts.callMs ?? WRITE_ACCESS_CALL_MS);
    return opts.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
  };
  return async (repo, login, installation) => {
    if (!LOGIN.test(login)) return false;
    const key = [installation, repo.owner.toLowerCase(), repo.repo.toLowerCase(), login.toLowerCase()].join('\n');
    const hit = kept.get(key);
    if (hit !== undefined && hit.until > opts.clock().getTime()) return hit.access;
    kept.delete(key);
    const token = await opts.auth.installationToken(installation);
    const http = createGithubHttp({ token, fetch: limited, ...(opts.apiBase === undefined ? {} : { apiBase: opts.apiBase }) });
    const res = await http.send('GET', `${http.repoUrl(repo)}/collaborators/${encodeURIComponent(login)}/permission`, 'application/vnd.github+json');
    let access: boolean;
    if (res.status === 404) {
      access = false;
    } else {
      if (!res.ok) throw new Error(`github_${res.status}`);
      const body = await jsonOf(res);
      if (!isObject(body) || typeof body.permission !== 'string') throw new Error('github_bad_response');
      access = body.permission === 'admin' || body.permission === 'write';
    }
    kept.set(key, { access, until: opts.clock().getTime() + WRITE_ACCESS_KEEP_MS });
    while (kept.size > WRITE_ACCESS_KEPT) kept.delete(kept.keys().next().value!);
    return access;
  };
}
