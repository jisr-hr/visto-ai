// The UI's route: the built files, the sign-in routes, the JSON reads of the frame and Activity, and the accounts, under one
// group (UI design 3.1, 3.2 and 5; calls 12, 13, 17, 23, 27 and 30; the password design 4.1, 4.3 and 4.5, calls 19 to 21); the
// two routes of the page of one review, GET /api/reviews/<run> and GET /api/pulls/<owner>/<repo>/<number>/reviews (the plan "The
// UI, One Review", calls 18 and 19), and POST /api/reviews/<run>/retry, which asks a failed review again; the four of Settings (the plan "The UI's Settings"); and the six of the plan "The UI's
// Overview, Repositories and Memory" (call 34): GET /api/overview, /api/health, /api/repositories,
// /api/repositories/<owner>/<repo>/quality and /api/memory, and PUT /api/memory/<id>, an admin's change. Every answer is built by
// headers.ts or files.ts. No log line holds a name, a login, a password or a hash. A name or a login is in the accounts' answers,
// in `/api/me` (the signed-in name), in Activity's rows (the requester's login), in the two review routes' (whose logins, texts
// and limits are call 16's), in Settings' answers (who saved each setting and each change, and the accounts `ui.accounts` lets in),
// and in Memory's records (the login of whoever wrote the words of a record of people stepping in), and in no other; the one-time
// password is in the answer of the route that made it only.
import { repoSettingsFor } from '../config/load.ts';
import { codeOf } from '../shell/codes.ts';
import type { UiAnswer, UiRequest, UiRoute } from '../shell/http.ts';
import { accountOf } from './accounts.ts';
import type { AccountChanges, Actor, Made, Refusal } from './accounts.ts';
import { activity, guestMe, me, reviews } from './api.ts';
import { memory, switchMemory, switchOf } from './memory.ts';
import { health, overview } from './overview.ts';
import { quality, repositories } from './quality.ts';
import type { InsightDeps } from './insight.ts';
import { pullReviews, review, reviewAgain } from './review.ts';
import type { ApiDeps } from './api.ts';
import type { AccountAnswer, Accounts, OneTime, Role, Ways } from './api-types.ts';
import { CSRF_HEADER, GUEST_CLEARED, GUEST_SET, cookiesOf, csrfOk, isGuest } from './auth.ts';
import type { Auth, Session } from './auth.ts';
import { fileAnswer } from './files.ts';
import type { UiFiles } from './files.ts';
import { decisionsCsv, exportFileName, rangeOf } from './decisions-export.ts';
import { SECURITY_HEADERS, csv, json, redirect } from './headers.ts';
import type { PasswordAuth } from './password-auth.ts';
import { saveOf, saveSettings, settingChanges, settingsExport, settingsView } from './settings.ts';
import type { SettingsApiDeps } from './settings.ts';

/** The fixed name a failed handler is logged with (call 30). */
type Handler = 'me' | 'activity' | 'reviews' | 'signout' | 'ways' | 'own_password' | 'accounts' | 'account_new' | 'account_role' | 'account_reset' | 'account_remove' | 'review' | 'pull_reviews'
  | 'review_again' | 'settings' | 'settings_save' | 'settings_changes' | 'settings_export' | 'overview' | 'health' | 'repositories' | 'quality' | 'memory' | 'memory_switch' | 'decisions';

/** The API's paths, each with the methods it answers (one, or several as `GET, PUT`). A path here with no case of its own below is not found. */
export const METHODS: ReadonlyMap<string, string> = new Map([
  ['/api/auth/ways', 'GET'], ['/api/auth/start', 'GET'], ['/api/auth/callback', 'GET'], ['/api/auth/guest', 'POST'],
  ['/api/auth/password', 'POST'], ['/api/auth/first-password', 'POST'], ['/api/auth/signout', 'POST'],
  ['/api/me', 'GET'], ['/api/me/password', 'POST'], ['/api/activity', 'GET'], ['/api/reviews', 'GET'],
  ['/api/accounts', 'GET'], ['/api/accounts/new', 'POST'], ['/api/accounts/role', 'POST'], ['/api/accounts/reset', 'POST'], ['/api/accounts/remove', 'POST'],
  ['/api/settings', 'GET, PUT'], ['/api/settings/changes', 'GET'], ['/api/settings/export', 'GET'],
  ['/api/overview', 'GET'], ['/api/health', 'GET'], ['/api/repositories', 'GET'], ['/api/memory', 'GET'],
]);

/** The settings' paths: with no settings given they are not found. */
const SETTINGS_PATHS: ReadonlySet<string> = new Set(['/api/settings', '/api/settings/changes', '/api/settings/export']);
/** The insight routes' exact paths: with no insight given they are not found. */
const INSIGHT_PATHS: ReadonlySet<string> = new Set(['/api/overview', '/api/health', '/api/repositories', '/api/memory']);

/** The paths of one review and of a pull request's reviews: a run, and an owner, a repo and a number, written as a person types them. */
export const ONE_REVIEW = /^\/api\/reviews\/([1-9][0-9]{0,9})$/;
/** A failed review asked again: POST, behind a session and the token, by any role. */
export const REVIEW_AGAIN = /^\/api\/reviews\/([1-9][0-9]{0,9})\/retry$/;
export const REPOSITORY_QUALITY = /^\/api\/repositories\/([^/]+)\/([^/]+)\/quality$/;
export const REPOSITORY_DECISIONS = /^\/api\/repositories\/([^/]+)\/([^/]+)\/decisions\.csv$/;
export const MEMORY_RECORD = /^\/api\/memory\/([1-9][0-9]{0,9})$/;
export const PULL_REVIEWS = /^\/api\/pulls\/([^/]+)\/([^/]+)\/([1-9][0-9]{0,9})\/reviews$/;
/** An owner or a repo, lower-cased, as GitHub writes them. */
const NAME = /^[a-z0-9_.-]{1,100}$/;

/** The status each refusal of an account change answers with. `bad_login` is the command's: the API names an account by its id. */
const REFUSED: Readonly<Record<Refusal, number>> = {
  signed_out: 401, forbidden: 403, not_found: 404, bad_name: 400, bad_login: 400,
  name_taken: 409, full: 409, last_admin: 409, github_account: 409, own_account: 409,
};
/** An account's id in a body: a whole number from 1 to this. */
const MAX_ID = 2147483647;
/** A name in a body is at most this many characters; its rule is the work's. */
const MAX_NAME = 200;

const refused = (status: number, code: string, extra: Record<string, string> = {}): UiAnswer => json(status, { error: code }, extra);
const refusal = (code: Refusal): UiAnswer => refused(REFUSED[code], code);
const noContent = (): UiAnswer => ({ status: 204, headers: { 'cache-control': 'no-store', ...SECURITY_HEADERS }, body: '' });

/** A content-type of JSON: its first value, lower-cased, is `application/json` or starts with `application/json;`. */
function isJson(type: string | undefined): boolean {
  if (type === undefined) return false;
  const lower = type.toLowerCase();
  return lower === 'application/json' || lower.startsWith('application/json;');
}

type Body = Record<string, unknown>;

/** The body, read as UTF-8, as a plain object; null when it is not JSON, or not an object (an array, null, a number, a string). */
function objectOf(body: Buffer): Body | null {
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Body : null;
}

/** Exactly these keys, each the object's own. */
function hasExactly(body: Body, keys: readonly string[]): boolean {
  return Object.keys(body).length === keys.length && keys.every((key) => Object.hasOwn(body, key));
}
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_ID;
const isRole = (value: unknown): value is Role => value === 'admin' || value === 'viewer';

/** The body of /api/accounts/new; null when it is not of its shape. */
function newOf(body: Body): { name: string; role: Role } | null {
  if (!hasExactly(body, ['name', 'role'])) return null;
  const { name, role } = body;
  return typeof name === 'string' && name.length <= MAX_NAME && isRole(role) ? { name, role } : null;
}

/** The body of /api/accounts/role; null when it is not of its shape. */
function roleOf(body: Body): { id: number; role: Role } | null {
  if (!hasExactly(body, ['id', 'role'])) return null;
  const { id, role } = body;
  return isId(id) && isRole(role) ? { id, role } : null;
}

/** The body of /api/accounts/reset and /remove; null when it is not of its shape. */
function idOf(body: Body): number | null {
  if (!hasExactly(body, ['id'])) return null;
  const { id } = body;
  return isId(id) ? id : null;
}

/** What a handler behind a session needs past the session: the token for a change, the admin role. */
interface Needs { change: boolean; admin: boolean }
const CHANGE: Needs = { change: true, admin: false };
const ADMIN_READ: Needs = { change: false, admin: true };
const ADMIN_CHANGE: Needs = { change: true, admin: true };

export function createUiRoute(deps: {
  auth: Auth; passwords: PasswordAuth; accounts: AccountChanges; api: ApiDeps; files: UiFiles;
  ui: { publicUrl: string; github: boolean; open?: true; guests?: true }; settings?: SettingsApiDeps; insight?: InsightDeps; log: (entry: Record<string, unknown>) => void;
  /** For tests: the export the decisions route runs; absent, `decisionsCsv`. */
  exportDecisions?: typeof decisionsCsv;
}): UiRoute {
  const { auth, passwords, accounts, api, files } = deps;
  const exportDecisions = deps.exportDecisions ?? decisionsCsv;
  /** Whether an export is under way in this service: a second one is refused while it runs. */
  let exporting = false;

  /** The work; one that rejects is internal_error, logged with its route's fixed name and its short code only. */
  async function guarded(handler: Handler, work: () => Promise<UiAnswer>): Promise<UiAnswer> {
    try {
      return await work();
    } catch (error) {
      deps.log({ event: 'ui_failed', route: handler, reason: codeOf(error) });
      return refused(500, 'internal_error');
    }
  }

  /**
   * A handler behind a session, its checks in order (call 20): a session (signed_out), the token for a change (csrf), the admin
   * role (forbidden). Each refusal reads nothing after it; the role is the account's at this request.
   */
  function behindSession(request: UiRequest, handler: Handler, needs: Needs, work: (session: Session) => Promise<UiAnswer>): Promise<UiAnswer> {
    return guarded(handler, async () => {
      const session = await auth.sessionOf(cookiesOf(request.headers.cookie));
      if (session === null) return refused(401, 'signed_out');
      if (needs.change && !csrfOk(session, request.headers[CSRF_HEADER])) return refused(403, 'csrf');
      if (needs.admin && session.role !== 'admin') return refused(403, 'forbidden');
      return work(session);
    });
  }

  /**
   * A handler that only reads (call 20, and the design "Look without signing in", 4.2): a session, else, with `ui.guests` on, a
   * guest's cookie, which runs the work with no session; else signed_out. No session object is ever made for a guest, so no
   * handler behind `behindSession` (a change, an admin's) can run for one.
   */
  function forReaders(request: UiRequest, handler: Handler, work: (session: Session | null) => Promise<UiAnswer>): Promise<UiAnswer> {
    return guarded(handler, async () => {
      const cookies = cookiesOf(request.headers.cookie);
      const session = await auth.sessionOf(cookies);
      if (session !== null) return work(session);
      if (deps.ui.guests === true && isGuest(cookies)) return work(null);
      return refused(401, 'signed_out');
    });
  }

  /** The answer of a guest's way in and way out: the cookie set or cleared, no body. */
  const guestCookie = (cookie: string): UiAnswer => ({ status: 204, headers: { 'set-cookie': cookie, 'cache-control': 'no-store', ...SECURITY_HEADERS }, body: '' });

  /** The body's checks, in order: a type of JSON (not_json), then a plain object (bad_request); then the work. */
  async function withBody(request: UiRequest, work: (body: Body) => Promise<UiAnswer>, refuse = refused): Promise<UiAnswer> {
    if (!isJson(request.headers['content-type'])) return refuse(415, 'not_json');
    const body = objectOf(request.body);
    if (body === null) return refuse(400, 'bad_request');
    return work(body);
  }

  /**
   * The two routes that change something without a session (call 21): the origin, exactly the UI's, before anything else. Each
   * refusal of their own is logged as a password sign-in refused as `bad_request`, its code the reason, with no name.
   */
  async function fromThePage(request: UiRequest, work: (body: Body) => Promise<UiAnswer>): Promise<UiAnswer> {
    const refuse = (status: number, code: string): UiAnswer => {
      deps.log({ event: 'ui_signin', way: 'password', outcome: 'bad_request', reason: code });
      return refused(status, code);
    };
    if (request.headers.origin !== deps.ui.publicUrl) return refuse(403, 'origin');
    return withBody(request, work, refuse);
  }

  /** The actor of a change: the session sessionOf read, read again under the lock by the work. */
  const actorOf = (session: Session): Actor => ({ by: 'session', idHash: session.idHash });
  const oneTimeOf = (made: Made, session: Session): OneTime => ({
    account: accountOf(made.account, api.clock(), session.accountId), oneTimePassword: made.oneTimePassword, expiresAt: made.expiresAt,
  });

  /** An admin's change (an account's or the settings') behind a session, the token and the admin role, with a body of its shape (rule 1). */
  function change<T>(request: UiRequest, handler: Handler, shape: (body: Body) => T | null, work: (session: Session, given: T) => Promise<UiAnswer>): Promise<UiAnswer> {
    return behindSession(request, handler, ADMIN_CHANGE, (session) => withBody(request, async (body) => {
      const given = shape(body);
      return given === null ? refused(400, 'bad_request') : work(session, given);
    }));
  }

  /** A save: an admin's change with a body of its shape, by the session's login. */
  const saveRoute = (request: UiRequest): Promise<UiAnswer> =>
    change(request, 'settings_save', saveOf, (session, save) => saveSettings(deps.settings!, session.login, save));

  return async (request) => {
    const { method, path } = request;
    // A method other than GET is the files' own refusal.
    if (path === '/') return method === 'GET' ? redirect('/ui/') : fileAnswer(files, method, path);
    if (path === '/ui' || path.startsWith('/ui/')) return fileAnswer(files, method, path);
    if (path.startsWith('/api/reviews/') || path.startsWith('/api/pulls/')) {
      const again = REVIEW_AGAIN.exec(path);
      if (again !== null) {
        const id = Number(again[1]);
        if (id > MAX_ID) return refused(404, 'not_found');
        if (method !== 'POST') return refused(405, 'method_not_allowed', { allow: 'POST' });
        return behindSession(request, 'review_again', CHANGE, async (session) => {
          // The posted review names who asked as @login: a password account's name is no GitHub login and could name a stranger, so it names nobody.
          const asked = await reviewAgain(api, id, session.kind === 'github' ? session.login : null);
          if (asked === 'not_found') return refused(404, 'not_found');
          if (asked === 'not_failed') return refused(409, 'not_failed');
          return json(200, { queued: true });
        });
      }
      const run = ONE_REVIEW.exec(path);
      const pull = run === null ? PULL_REVIEWS.exec(path) : null;
      const number = pull === null ? 0 : Number(pull[3]);
      const owner = pull === null ? '' : pull[1]!.toLowerCase();
      const repo = pull === null ? '' : pull[2]!.toLowerCase();
      const valid = run !== null ? Number(run[1]) <= MAX_ID : pull !== null && number <= MAX_ID && NAME.test(owner) && NAME.test(repo);
      if (!valid) return refused(404, 'not_found');
      if (method !== 'GET') return refused(405, 'method_not_allowed', { allow: 'GET' });
      if (run !== null) {
        return forReaders(request, 'review', async () => {
          const found = await review(api, Number(run[1]));
          return found === null ? refused(404, 'not_found') : json(200, found);
        });
      }
      return forReaders(request, 'pull_reviews', async () => json(200, await pullReviews(api, { service: 'github', owner, repo, number })));
    }
    if (path.startsWith('/api/repositories/') || path.startsWith('/api/memory/')) {
      const found = REPOSITORY_QUALITY.exec(path);
      const exported = found === null ? REPOSITORY_DECISIONS.exec(path) : null;
      const record = found === null && exported === null ? MEMORY_RECORD.exec(path) : null;
      const named = found ?? exported;
      const owner = named === null ? '' : named[1]!.toLowerCase();
      const repo = named === null ? '' : named[2]!.toLowerCase();
      const valid = named !== null ? NAME.test(owner) && NAME.test(repo) : record !== null && Number(record[1]) <= MAX_ID;
      if (!valid || deps.insight === undefined) return refused(404, 'not_found');
      const insight = deps.insight;
      if (exported !== null) {
        if (method !== 'GET') return refused(405, 'method_not_allowed', { allow: 'GET' });
        // An admin's: a viewer is forbidden, a guest and no one are signed out, and nothing is read for them.
        return behindSession(request, 'decisions', ADMIN_READ, async () => {
          const query = new URLSearchParams(request.query);
          const range = rangeOf(query.get('from'), query.get('to'));
          if (range === 'bad_request') return refused(400, 'bad_request');
          if (exporting) return refused(503, 'busy');
          exporting = true;
          try {
            const name = `${owner}/${repo}`;
            const threshold = repoSettingsFor(insight.inForce(), name).scoreThreshold;
            const made = await exportDecisions({ db: insight.db, clock: insight.clock, threshold, turn: (work) => insight.quality.turn(work), stopped: () => insight.quality.stopped() }, name, range)
              .catch((error: unknown) => (error instanceof Error && error.message === 'stopped' ? 'stopped' as const : Promise.reject(error)));
            if (made === 'stopped') return refused(503, 'busy');
            if (made === 'range_too_large') return refused(422, 'range_too_large');
            deps.log({ event: 'decisions_export', way: 'ui', repo: name, rows: made.rows });
            return csv(exportFileName(name, range), made.csv);
          } finally {
            exporting = false;
          }
        });
      }
      if (found !== null) {
        if (method !== 'GET') return refused(405, 'method_not_allowed', { allow: 'GET' });
        return forReaders(request, 'quality', async () => {
          const answer = await quality(insight, `${owner}/${repo}`, new URLSearchParams(request.query));
          return answer === 'bad_request' ? refused(400, 'bad_request') : json(200, answer);
        });
      }
      if (method !== 'PUT') return refused(405, 'method_not_allowed', { allow: 'PUT' });
      const id = Number(record![1]);
      return behindSession(request, 'memory_switch', ADMIN_CHANGE, (session) => withBody(request, async (body) => {
        const given = switchOf(body);
        if (given === null) return refused(400, 'bad_request');
        const switched = await switchMemory({ ...insight, log: deps.log }, id, given.on, session.login);
        return switched === null ? refused(404, 'not_found') : json(200, { record: switched });
      }));
    }
    const allowed = METHODS.get(path);
    if (allowed === undefined) return refused(404, 'not_found');
    // Before any read: a known path with another method is refused whoever asks.
    // The settings routes are there only when the settings are given.
    if (SETTINGS_PATHS.has(path) && deps.settings === undefined) return refused(404, 'not_found');
    if (INSIGHT_PATHS.has(path) && deps.insight === undefined) return refused(404, 'not_found');
    // A guest's way in is there only with guests on: without them every method of it is not found, as before the key existed.
    if (path === '/api/auth/guest' && deps.ui.guests !== true) return refused(404, 'not_found');
    if (!allowed.split(', ').includes(method)) return refused(405, 'method_not_allowed', { allow: allowed });
    switch (path) {
      case '/api/auth/ways':
        return guarded('ways', async () => {
          const open = deps.ui.github && deps.ui.open === true;
          return json(200, { github: deps.ui.github, ...(open ? { open: true as const } : {}), ...(open && deps.ui.guests === true ? { guests: true as const } : {}) } satisfies Ways);
        });
      // Look without signing in: from the page's own origin, nothing read or stored, the guest's cookie set.
      case '/api/auth/guest':
        if (request.headers.origin !== deps.ui.publicUrl) {
          deps.log({ event: 'ui_signin', way: 'guest', outcome: 'bad_request', reason: 'origin' });
          return refused(403, 'origin');
        }
        deps.log({ event: 'ui_signin', way: 'guest', outcome: 'ok', reason: null });
        return guestCookie(GUEST_SET);
      // GitHub sign-in off: not found, and nothing is read.
      case '/api/auth/start':
        return deps.ui.github ? auth.start(new URLSearchParams(request.query).get('remember') === '1') : refused(404, 'not_found');
      case '/api/auth/callback':
        return deps.ui.github ? auth.finish(new URLSearchParams(request.query), cookiesOf(request.headers.cookie)) : refused(404, 'not_found');
      // Each answers and logs its own failures, and never rejects.
      case '/api/auth/password':
        return fromThePage(request, (body) => passwords.signIn(body));
      case '/api/auth/first-password':
        return fromThePage(request, (body) => passwords.firstPassword(body));
      case '/api/auth/signout':
        if (deps.ui.guests !== true) return behindSession(request, 'signout', CHANGE, (session) => auth.signOut(session));
        // With guests on, a guest leaves here too: no token to check, so the origin is, and the guest's cookie is cleared.
        return guarded('signout', async () => {
          const cookies = cookiesOf(request.headers.cookie);
          const session = await auth.sessionOf(cookies);
          if (session !== null) return csrfOk(session, request.headers[CSRF_HEADER]) ? auth.signOut(session) : refused(403, 'csrf');
          if (!isGuest(cookies)) return refused(401, 'signed_out');
          return request.headers.origin === deps.ui.publicUrl ? guestCookie(GUEST_CLEARED) : refused(403, 'origin');
        });
      case '/api/me':
        return forReaders(request, 'me', async (session) => json(200, session === null ? await guestMe(api) : await me(api, session)));
      case '/api/me/password':
        return behindSession(request, 'own_password', CHANGE, (session) => withBody(request, (body) => passwords.change(session, body)));
      case '/api/activity':
        return forReaders(request, 'activity', async () => json(200, await activity(api)));
      case '/api/reviews':
        return forReaders(request, 'reviews', async () => {
          const found = await reviews(api, new URLSearchParams(request.query));
          return found === 'bad_request' ? refused(400, 'bad_request') : json(200, found);
        });
      case '/api/accounts':
        return behindSession(request, 'accounts', ADMIN_READ, async (session) => {
          const now = api.clock();
          const rows = await accounts.list();
          return json(200, { now: now.toISOString(), accounts: rows.map((row) => accountOf(row, now, session.accountId)) } satisfies Accounts);
        });
      case '/api/accounts/new':
        return change(request, 'account_new', newOf, async (session, given) => {
          const made = await accounts.make(actorOf(session), given.name, given.role);
          return typeof made === 'string' ? refusal(made) : json(201, oneTimeOf(made, session));
        });
      case '/api/accounts/role':
        return change(request, 'account_role', roleOf, async (session, given) => {
          const roled = await accounts.setRole(actorOf(session), { id: given.id }, given.role);
          if (typeof roled === 'string') return refusal(roled);
          return json(200, { account: accountOf(roled.account, api.clock(), session.accountId) } satisfies AccountAnswer);
        });
      case '/api/accounts/reset':
        return change(request, 'account_reset', idOf, async (session, id) => {
          const made = await accounts.reset(actorOf(session), { id });
          return typeof made === 'string' ? refusal(made) : json(200, oneTimeOf(made, session));
        });
      case '/api/accounts/remove':
        return change(request, 'account_remove', idOf, async (session, id) => {
          const gone = await accounts.remove(actorOf(session), id);
          return typeof gone === 'string' ? refusal(gone) : noContent();
        });
      case '/api/settings':
        return method === 'PUT' ? saveRoute(request) : behindSession(request, 'settings', ADMIN_READ, async () => json(200, await settingsView(deps.settings!)));
      case '/api/settings/changes':
        return behindSession(request, 'settings_changes', ADMIN_READ, async () => {
          const found = await settingChanges(deps.settings!, new URLSearchParams(request.query));
          return found === 'bad_request' ? refused(400, 'bad_request') : json(200, found);
        });
      case '/api/settings/export':
        return behindSession(request, 'settings_export', ADMIN_READ, async () => json(200, settingsExport(deps.settings!)));
      case '/api/overview':
        return forReaders(request, 'overview', async () => {
          const found = await overview(deps.insight!, new URLSearchParams(request.query));
          return found === 'bad_request' ? refused(400, 'bad_request') : json(200, found);
        });
      case '/api/health':
        return forReaders(request, 'health', async () => json(200, await health(deps.insight!)));
      case '/api/repositories':
        return forReaders(request, 'repositories', async () => json(200, await repositories(deps.insight!)));
      case '/api/memory':
        return forReaders(request, 'memory', async () => {
          const found = await memory(deps.insight!, new URLSearchParams(request.query));
          return found === 'bad_request' ? refused(400, 'bad_request') : json(200, found);
        });
      default:
        // A path of METHODS with no case of its own reads nothing.
        return refused(404, 'not_found');
    }
  };
}
