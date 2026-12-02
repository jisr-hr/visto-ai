import { codeOf } from '../shell/codes.ts';

/** Why the author of a pull request keeps it from an automatic approval. */
export type AuthorRefusal = { code: 'author_not_listed' } | { code: 'author_unreadable'; detail: string };

// A login a team can hold: no bot, which is never a team member. The underscore is an Enterprise Managed User's.
const PLAIN_LOGIN = /^[A-Za-z0-9_-]{1,39}$/;
// What GitHub's reads give for a deleted account, or one they could not tell: never a person who may be approved.
const GHOST = 'ghost';

/**
 * The author check: null when the list is empty or admits `author`, the login that opened the pull request. Accounts are matched
 * first, ignoring case; then the teams of `owner`'s organization, in list order, with `isTeamMember`. A team of another organization
 * is never read, as the repository's installation cannot read it. A lookup that fails is passed over, and gives `author_unreadable`
 * only when nothing admits. What cannot be read is never an admission. Never rejects.
 */
export async function authorRefusal(
  list: readonly string[], author: string, owner: string,
  isTeamMember: (team: string, login: string) => Promise<boolean>,
): Promise<AuthorRefusal | null> {
  const unreadable: AuthorRefusal = { code: 'author_unreadable', detail: 'internal_error' };
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) return unreadable;
  if (list.length === 0) return null;
  if (typeof author !== 'string' || author === '') return unreadable;
  const login = author.toLowerCase();
  if (login === GHOST) return { code: 'author_not_listed' };

  const teams = list.filter((entry) => entry.includes('/'));
  if (list.some((entry) => !entry.includes('/') && entry.toLowerCase() === login)) return null;
  if (!PLAIN_LOGIN.test(author) || typeof owner !== 'string') return { code: 'author_not_listed' };
  const org = `${owner.toLowerCase()}/`;
  let failed: string | null = null;
  for (const team of teams) {
    if (!team.toLowerCase().startsWith(org)) continue;
    try {
      if ((await isTeamMember(team, author)) === true) return null;
    } catch (error) {
      failed ??= codeOf(error);
    }
  }
  return failed === null ? { code: 'author_not_listed' } : { code: 'author_unreadable', detail: failed };
}
