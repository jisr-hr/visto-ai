// The one way the frontend reaches data (UI design 3.1; calls 13 and 23; the password design 4.3 and 4.5, call 19): same-origin
// requests under /api/ that accept JSON; a body is sent as JSON, and a change behind a session sends the token for changes in its
// header. An answer that is not ok rejects with its status and its short code. No password, one-time password or name is put in
// an address, a log or an error: they travel in the body only.
import { useEffect, useRef, useState } from 'react';
import type {
  AccountAnswer, Accounts, Activity, ApiError, Health, Me, MemoryKind, MemorySwitched, MemoryView, OneReview, OneTime, Overview, PullReviews, QualityAnswer,
  QualityWindow, Repositories, Reviews, Role, SettingChanges, SettingIssue, SettingsExport, SettingsInvalid, SettingsSave, SettingsSaved, SettingsView, SignInStep, Ways,
  WindowDays,
} from './api-types.ts';

/**
 * A request the API did not answer with success; not `ApiError`, which is the JSON type of the answer it carries. A request
 * that reached no answer is status 0, `network`; an ok answer that is not JSON keeps its status, `unreadable`.
 */
export class RequestFailed extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string) {
    super(`The request failed: ${status} ${code}.`);
    this.name = 'RequestFailed';
    this.status = status;
    this.code = code;
  }
}

export interface ReviewQuery { repo?: string; outcome?: 'approved' | 'needs_person' | 'failed'; q?: string; before?: number }
export interface MemoryQuery { kind?: MemoryKind; repo?: string; q?: string; before?: number }
export interface Api {
  me(): Promise<Me>; activity(): Promise<Activity>; reviews(query: ReviewQuery): Promise<Reviews>; signOut(csrf: string): Promise<void>;
  ways(): Promise<Ways>;
  // Look without signing in (`ways.guests`): the service sets a guest's cookie; 204, nothing to read.
  guest(): Promise<void>;
  // `remember`: a session of 30 days rather than twelve hours.
  passwordSignIn(name: string, password: string, remember: boolean): Promise<SignInStep>;
  firstPassword(name: string, oneTimePassword: string, password: string, remember: boolean): Promise<SignInStep>;
  changePassword(csrf: string, current: string, password: string): Promise<void>;
  accounts(): Promise<Accounts>;
  makeAccount(csrf: string, name: string, role: Role): Promise<OneTime>;
  setRole(csrf: string, id: number, role: Role): Promise<AccountAnswer>;
  resetPassword(csrf: string, id: number): Promise<OneTime>;
  removeAccount(csrf: string, id: number): Promise<void>;
  review(run: number): Promise<OneReview>;
  /** Asks a failed review again; rejects RequestFailed (409 'not_failed' when the run did not fail). */
  reviewAgain(csrf: string, run: number): Promise<void>;
  pullReviews(repository: string, number: number): Promise<PullReviews>;
  settings(): Promise<SettingsView>;
  /** 200 resolves saved with the new view; 422 holding issues resolves invalid; any other refusal rejects RequestFailed (409 'changed' among them). */
  /** `restarting`: the service stops once the save is answered, and starts again on the saved settings (absent: it does not). */
  saveSettings(csrf: string, save: SettingsSave): Promise<{ kind: 'saved'; view: SettingsView; restarting?: boolean } | { kind: 'invalid'; issues: SettingIssue[] }>;
  settingChanges(before?: number): Promise<SettingChanges>;
  settingsExport(): Promise<SettingsExport>;
  overview(days: WindowDays): Promise<Overview>;
  health(): Promise<Health>;
  repositories(): Promise<Repositories>;
  quality(repository: string, window: QualityWindow): Promise<QualityAnswer>;
  /** An admin's download; `range` null: every decision. Rejects RequestFailed (422 'range_too_large', 503 'busy'). */
  decisions(repository: string, range: { from: string; to: string } | null): Promise<{ name: string; file: Blob }>;
  memory(query: MemoryQuery): Promise<MemoryView>;
  switchMemory(csrf: string, id: number, on: boolean): Promise<MemorySwitched>;
}

const CSRF_HEADER = 'x-visto-csrf';
/** A short code as the API writes one; anything else an answer carries reads as `unknown`. */
const SHORT_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** The code of a refusal: its ApiError's, else `unknown` (a body that is not one, such as the listener's plain `busy`). */
async function codeOf(response: Response): Promise<string> {
  try {
    const body: unknown = await response.json();
    const code = typeof body === 'object' && body !== null ? (body as Partial<ApiError>).error : undefined;
    return typeof code === 'string' && SHORT_CODE.test(code) ? code : 'unknown';
  } catch {
    return 'unknown';
  }
}

export function createApi(fetchFn?: typeof fetch): Api {
  // Called as a function of its own, never as a method of another object, which a browser's fetch refuses.
  const call: typeof fetch = fetchFn ?? ((input, init) => fetch(input, init));

  /** The request, as it is answered: a network failure is status 0, `network`. A body is sent as JSON, said so in its content-type. */
  async function request(method: 'GET' | 'POST' | 'PUT', path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Response> {
    const init: RequestInit = { method, credentials: 'same-origin', headers: { accept: 'application/json', ...headers } };
    if (body !== undefined) {
      init.headers = { accept: 'application/json', 'content-type': 'application/json', ...headers };
      init.body = JSON.stringify(body);
    }
    try {
      return await call(path, init);
    } catch {
      throw new RequestFailed(0, 'network');
    }
  }

  /** An answer that is not ok rejects with its status and its code. */
  async function send(method: 'GET' | 'POST' | 'PUT', path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Response> {
    const response = await request(method, path, headers, body);
    if (!response.ok) throw new RequestFailed(response.status, await codeOf(response));
    return response;
  }

  /** An ok answer that is not JSON is `unreadable`. */
  async function answerOf<T>(response: Response): Promise<T> {
    try {
      return (await response.json()) as T;
    } catch {
      throw new RequestFailed(response.status, 'unreadable');
    }
  }

  const read = async <T>(path: string): Promise<T> => answerOf<T>(await send('GET', path));
  /** A change; `csrf` given, behind a session with its token. Its answer is JSON. */
  const post = async <T>(path: string, body: unknown, csrf?: string): Promise<T> =>
    answerOf<T>(await send('POST', path, csrf === undefined ? {} : { [CSRF_HEADER]: csrf }, body));
  /** A change behind a session answered 204: no body is read. */
  const postEmpty = async (path: string, body: unknown, csrf: string): Promise<void> => {
    await send('POST', path, { [CSRF_HEADER]: csrf }, body);
  };

  /** The save: a 422 with issues is an answer, its body read once; any other refusal is as `send` reads it. */
  async function saveSettings(csrf: string, save: SettingsSave): Promise<{ kind: 'saved'; view: SettingsView; restarting?: boolean } | { kind: 'invalid'; issues: SettingIssue[] }> {
    const response = await request('PUT', '/api/settings', { [CSRF_HEADER]: csrf }, save);
    if (response.ok) {
      const { restarting, ...view } = await answerOf<SettingsSaved>(response);
      return { kind: 'saved', view, restarting: restarting === true };
    }
    if (response.status === 422) {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // Not JSON: it carries no code either.
      }
      const invalid = body as Partial<SettingsInvalid> | null;
      if (typeof invalid === 'object' && invalid !== null) {
        if (invalid.error === 'invalid' && Array.isArray(invalid.issues)) return { kind: 'invalid', issues: invalid.issues };
        if (typeof invalid.error === 'string' && SHORT_CODE.test(invalid.error)) throw new RequestFailed(422, invalid.error);
      }
      throw new RequestFailed(422, 'unknown');
    }
    throw new RequestFailed(response.status, await codeOf(response));
  }

  return {
    me: () => read<Me>('/api/me'),
    activity: () => read<Activity>('/api/activity'),
    reviews(query) {
      const params = new URLSearchParams();
      // A value written empty is sent as none (the API reads an empty one as absent too).
      if (query.repo) params.set('repo', query.repo);
      if (query.outcome) params.set('outcome', query.outcome);
      if (query.q) params.set('q', query.q);
      if (query.before !== undefined) params.set('before', String(query.before));
      const search = params.toString();
      return read<Reviews>(search === '' ? '/api/reviews' : `/api/reviews?${search}`);
    },
    async signOut(csrf) {
      // 204, no body to read.
      await send('POST', '/api/auth/signout', { [CSRF_HEADER]: csrf });
    },
    async guest() {
      // 204, no body to read, and no token: a guest has none.
      await send('POST', '/api/auth/guest');
    },
    async reviewAgain(csrf, run) {
      await send('POST', `/api/reviews/${run}/retry`, { [CSRF_HEADER]: csrf });
    },
    ways: () => read<Ways>('/api/auth/ways'),
    // The two that sign in have no session yet, so no token: the service checks their Origin instead.
    passwordSignIn: (name, password, remember) => post<SignInStep>('/api/auth/password', { name, password, remember }),
    firstPassword: (name, oneTimePassword, password, remember) => post<SignInStep>('/api/auth/first-password', { name, oneTimePassword, password, remember }),
    changePassword: (csrf, current, password) => postEmpty('/api/me/password', { current, password }, csrf),
    accounts: () => read<Accounts>('/api/accounts'),
    makeAccount: (csrf, name, role) => post<OneTime>('/api/accounts/new', { name, role }, csrf),
    setRole: (csrf, id, role) => post<AccountAnswer>('/api/accounts/role', { id, role }, csrf),
    resetPassword: (csrf, id) => post<OneTime>('/api/accounts/reset', { id }, csrf),
    removeAccount: (csrf, id) => postEmpty('/api/accounts/remove', { id }, csrf),
    review: (run) => read<OneReview>(`/api/reviews/${run}`),
    pullReviews(repository, number) {
      // 'owner/repo' split at its first slash.
      const slash = repository.indexOf('/');
      const owner = slash < 0 ? repository : repository.slice(0, slash);
      const repo = slash < 0 ? '' : repository.slice(slash + 1);
      return read<PullReviews>(`/api/pulls/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/reviews`);
    },
    settings: () => read<SettingsView>('/api/settings'),
    saveSettings,
    settingChanges: (before) => read<SettingChanges>(before === undefined ? '/api/settings/changes' : `/api/settings/changes?before=${before}`),
    settingsExport: () => read<SettingsExport>('/api/settings/export'),
    overview: (days) => read<Overview>(`/api/overview?days=${days}`),
    health: () => read<Health>('/api/health'),
    repositories: () => read<Repositories>('/api/repositories'),
    quality(repository, window) {
      // 'owner/repo' split at its first slash.
      const slash = repository.indexOf('/');
      const owner = slash < 0 ? repository : repository.slice(0, slash);
      const repo = slash < 0 ? '' : repository.slice(slash + 1);
      return read<QualityAnswer>(`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/quality?days=${window}`);
    },
    async decisions(repository, range) {
      // 'owner/repo' split at its first slash.
      const slash = repository.indexOf('/');
      const owner = slash < 0 ? repository : repository.slice(0, slash);
      const repo = slash < 0 ? '' : repository.slice(slash + 1);
      const path = `/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/decisions.csv`;
      const query = range === null ? '' : `?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
      // A GET: no token. The file is not JSON, so the answer is read as a Blob and not through `answerOf`.
      const response = await send('GET', `${path}${query}`, { accept: 'text/csv' });
      let file: Blob;
      try {
        file = await response.blob();
      } catch {
        throw new RequestFailed(response.status, 'unreadable');
      }
      const named = /filename="([A-Za-z0-9._-]+)"/.exec(response.headers.get('content-disposition') ?? '');
      return { name: named?.[1] ?? 'decisions.csv', file };
    },
    memory(query) {
      const params = new URLSearchParams();
      if (query.kind) params.set('kind', query.kind);
      if (query.repo) params.set('repo', query.repo);
      if (query.q) params.set('q', query.q);
      if (query.before !== undefined) params.set('before', String(query.before));
      const search = params.toString();
      return read<MemoryView>(search === '' ? '/api/memory' : `/api/memory?${search}`);
    },
    switchMemory: async (csrf, id, on) => answerOf<MemorySwitched>(await send('PUT', `/api/memory/${id}`, { [CSRF_HEADER]: csrf }, { on })),
  };
}

interface Polled<T> { data: T | null; failed: boolean; error: RequestFailed | null }
const NONE = { data: null, failed: false, error: null } as const;

/**
 * Reads at once, then `ms` after each read ends, never while the page is hidden, and at once when it shows again; an `ms` not
 * above 0 reads once. The data is always the latest answer for `key`: a new key starts again from none and reads at once, and
 * an answer for an earlier key is dropped. A read that fails keeps the last answer and says it failed until one works; its
 * error is the `RequestFailed` it rejected with, or null for any other.
 */
export function usePoll<T>(read: () => Promise<T>, ms: number, key: string): Polled<T> {
  const [state, setState] = useState<Polled<T> & { key: string }>({ ...NONE, key });
  const latest = useRef(read);
  useEffect(() => {
    latest.current = read;
  });

  useEffect(() => {
    const repeats = Number.isFinite(ms) && ms > 0;
    let live = true;
    let reading = false;
    let reads = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const due = (): void => {
      clearTimeout(timer);
      timer = undefined;
      if (!live || reading || document.visibilityState === 'hidden') return;
      if (!repeats && reads > 0) return;
      reading = true;
      reads += 1;
      latest.current().then(
        (data) => {
          if (live) setState({ key, data, failed: false, error: null });
        },
        (error: unknown) => {
          if (live) {
            setState((last) => ({
              key, data: last.key === key ? last.data : null, failed: true, error: error instanceof RequestFailed ? error : null,
            }));
          }
        },
      ).finally(() => {
        reading = false;
        if (live && repeats && document.visibilityState !== 'hidden') timer = setTimeout(due, ms);
      });
    };
    const shown = (): void => {
      if (document.visibilityState !== 'hidden') due();
    };

    document.addEventListener('visibilitychange', shown);
    due();
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', shown);
    };
  }, [key, ms]);

  if (state.key !== key) return NONE;
  return { data: state.data, failed: state.failed, error: state.error };
}
