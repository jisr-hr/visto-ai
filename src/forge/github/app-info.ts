import type { AppIdentity, AppInfo, FeatureOff, GateNeeds } from '../types.ts';
import type { AppAuth } from './app-auth.ts';
import { isObject, jsonOf } from './http.ts';

const READ = new Set(['read', 'write', 'admin']);
const WRITE = new Set(['write', 'admin']);

/** What the app lacks, one entry for each permission or event a feature needs and the app has not got. */
/** `approvalTeams`: some repository with approval on lists a team among the authors it may approve, which is read with members. */
export function missingFor(info: AppInfo, dryRun: boolean, gate?: GateNeeds, approval?: boolean, uiTeam?: boolean, approvalTeams?: boolean): FeatureOff[] {
  const missing: FeatureOff[] = [];
  const need = (feature: FeatureOff['feature'], permission: string, level: 'read' | 'write'): void => {
    if (!(level === 'read' ? READ : WRITE).has(info.permissions[permission] ?? '')) missing.push({ feature, missing: `${permission}:${level}` });
  };
  const subscribe = (feature: FeatureOff['feature'], event: string): void => {
    if (!info.events.includes(event)) missing.push({ feature, missing: `event:${event}` });
  };
  need('reviews', 'pull_requests', 'read');
  need('reviews', 'contents', 'read');
  subscribe('reviews', 'pull_request');
  if (!dryRun) need('publishing', 'pull_requests', 'write');
  if (!dryRun) need('resolving', 'contents', 'write');
  if (!dryRun) need('commands', 'issues', 'write');
  subscribe('commands', 'issue_comment');
  for (const event of ['pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread', 'issue_comment']) subscribe('capture', event);
  if (!dryRun && gate !== undefined) {
    if (gate.check) {
      need('gate', 'checks', 'write');
      subscribe('gate', 'check_run');
    }
    if (gate.statuses) need('gate', 'statuses', 'read');
    if (gate.members) need('gate', 'members', 'read');
  }
  // The branch protection is read with administration; an approval is posted, read and dismissed with pull requests.
  if (!dryRun && approval === true) {
    need('approval', 'administration', 'read');
    need('approval', 'pull_requests', 'write');
    subscribe('approval', 'pull_request_review');
    if (approvalTeams === true) need('approval', 'members', 'read');
  }
  // A sign-in reads the team's membership, in dry run too.
  if (uiTeam === true) need('ui', 'members', 'read');
  return missing;
}

export function createAppInfo(opts: { auth: AppAuth; fetch: typeof fetch; apiBase?: string }): AppIdentity {
  const apiBase = (opts.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
  let kept: AppInfo | undefined;
  let running: Promise<AppInfo> | undefined;

  async function fetchInfo(): Promise<AppInfo> {
    let res: Response;
    try {
      res = await opts.fetch(`${apiBase}/app`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${opts.auth.appToken()}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'visto-ai',
          Accept: 'application/vnd.github+json',
        },
      });
    } catch {
      throw new Error('github_network');
    }
    if (!res.ok) throw new Error(`github_${res.status}`);
    const body = await jsonOf(res);
    if (!isObject(body) || typeof body.slug !== 'string' || body.slug === '' || !isObject(body.permissions)
      || !Array.isArray(body.events) || !body.events.every((e) => typeof e === 'string')) throw new Error('github_bad_response');
    const permissions: Record<string, string> = {};
    for (const [name, level] of Object.entries(body.permissions)) {
      if (typeof level !== 'string') throw new Error('github_bad_response');
      permissions[name] = level;
    }
    return { botLogin: `${body.slug}[bot]`, permissions, events: body.events as string[] };
  }

  function read(): Promise<AppInfo> {
    if (kept !== undefined) return Promise.resolve(kept);
    if (running !== undefined) return running;
    const started = fetchInfo().then((info) => (kept = info)).finally(() => { running = undefined; });
    running = started;
    return started;
  }

  return {
    read,
    lacks: async (dryRun, gate, approval, uiTeam, approvalTeams) => missingFor(await read(), dryRun, gate, approval, uiTeam, approvalTeams),
    canResolve: async () => WRITE.has((await read()).permissions.contents ?? ''),
  };
}
