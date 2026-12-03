// The branch form's reader: a local repository's changes between two commits, read with git and never written.
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import type { ChangedFile, FileStatus, PullRequestInfo, Source } from '../types.ts';

/** A failure of the local reader; its message is a short code. */
export class LocalGitError extends Error {
  override name = 'LocalGitError';
}

/** Runs one git command in the folder it was made for. Rejects with a LocalGitError; git's own error text is never kept. */
export type Git = (args: string[], options?: { maxBytes?: number; okCodes?: number[] }) => Promise<{ code: number; stdout: Buffer }>;

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 3000;                    // as many as the GitHub reader lists
const MAX_CONTENT_CHARS = 2_000_000;       // as the GitHub reader
const MAX_CONTENT_BYTES = 8_000_000;       // above this a file is not read at all
const BINARY_SCAN_BYTES = 8000;

// The options that make a file's diff what GitHub shows, whatever the person's git settings say.
const DIFF_SETTINGS = ['-c', 'diff.suppressBlankEmpty=false', '-c', 'core.quotePath=false'];
const DIFF_OPTIONS = [
  '-U3', '--inter-hunk-context=0', '--no-relative', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '--diff-algorithm=default', '-M',
];

/**
 * Git with no shell, no index written, no file-system monitor run, no object fetched for a partial clone, no prompt and no
 * path read as a pattern.
 */
export function createGit(folder: string, env: NodeJS.ProcessEnv): Git {
  const fullEnv = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' };
  return (args, options = {}) => new Promise((resolve, reject) => {
    const okCodes = options.okCodes ?? [0];
    execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: folder, env: fullEnv, encoding: 'buffer', maxBuffer: options.maxBytes ?? MAX_OUTPUT_BYTES, windowsHide: true,
    }, (error, stdout) => {
      if (error === null) {
        if (okCodes.includes(0)) resolve({ code: 0, stdout });
        else reject(new LocalGitError('git_failed'));
        return;
      }
      const code: unknown = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') reject(new LocalGitError('git_not_found'));
      else if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new LocalGitError('git_output_too_large'));
      else if (typeof code === 'number' && okCodes.includes(code)) resolve({ code, stdout });
      else reject(new LocalGitError('git_failed'));
    });
  });
}

const STATUS: Record<string, FileStatus> = { A: 'added', M: 'modified', D: 'removed', R: 'renamed', T: 'modified', C: 'added' };

// git's text from the first hunk of the first file's section; null when that section has no hunk. A path also matches
// the files under a folder of its name, which git lists after it: their sections are not this file's.
function patchOf(text: string): string | null {
  const lines = text.split('\n');
  const next = lines.findIndex((l, i) => i > 0 && l.startsWith('diff --git '));
  const own = next < 0 ? lines : lines.slice(0, next);
  const start = own.findIndex((l) => l.startsWith('@@'));
  if (start < 0) return null;
  return own.slice(start).join('\n').replace(/\n+$/, '');
}

function countLines(patch: string | null, mark: string): number {
  return patch === null ? 0 : patch.split('\n').filter((l) => l.startsWith(mark)).length;
}

// Cut without splitting a surrogate pair.
function cutText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const code = text.charCodeAt(limit - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit);
}

function checkPath(path: string): void {
  if (path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) throw new LocalGitError('bad_path');
}

interface Entry { mode: string; type: string; oid: string; size: number | null }

/** A local branch's files and contents. `teamCommit`: the `--base` tip, where the team file is read. */
export function createLocalSource(git: Git, teamCommit: string): Source {
  async function entryAt(commit: string, path: string): Promise<Entry | null> {
    checkPath(path);
    const { stdout } = await git(['ls-tree', '-l', '-z', '--full-tree', commit, '--', path]);
    for (const record of stdout.toString('utf8').split('\0')) {
      const m = /^([0-7]+) ([a-z]+) ([0-9a-f]+) +(-|[0-9]+)\t([^]*)$/.exec(record);
      if (m !== null && m[5] === path) return { mode: m[1]!, type: m[2]!, oid: m[3]!, size: m[4] === '-' ? null : Number(m[4]) };
    }
    return null;
  }

  async function blob(oid: string): Promise<Buffer> {
    return (await git(['cat-file', 'blob', oid])).stdout;
  }

  return {
    async listFiles(pr: PullRequestInfo): Promise<ChangedFile[]> {
      const { stdout } = await git(['diff', '-z', '--name-status', '--no-relative', '-M', pr.baseSha, pr.headSha]);
      const parts = stdout.toString('utf8').split('\0');
      const listed: Array<{ status: FileStatus; type: boolean; path: string; previousPath: string | null }> = [];
      for (let i = 0; i < parts.length && parts[i] !== ''; ) {
        const code = parts[i]!.charAt(0);
        const status = STATUS[code];
        if (status === undefined) throw new LocalGitError('git_bad_output');
        if (code === 'R' || code === 'C') {
          const [from, to] = [parts[i + 1], parts[i + 2]];
          if (from === undefined || to === undefined) throw new LocalGitError('git_bad_output');
          listed.push({ status, type: false, path: to, previousPath: code === 'R' ? from : null });
          i += 3;
        } else {
          const path = parts[i + 1];
          if (path === undefined) throw new LocalGitError('git_bad_output');
          listed.push({ status, type: code === 'T', path, previousPath: null });
          i += 2;
        }
      }
      if (listed.length > MAX_FILES) throw new Error('too_many_files');
      const files: ChangedFile[] = [];
      for (const f of listed) {
        // A type change is written by git as a delete and an add: the engine makes its patch from the two contents.
        let patch: string | null = null;
        if (!f.type) {
          const paths = f.previousPath === null ? [f.path] : [f.previousPath, f.path];
          const diff = await git([...DIFF_SETTINGS, 'diff', ...DIFF_OPTIONS, pr.baseSha, pr.headSha, '--', ...paths]);
          patch = patchOf(diff.stdout.toString('utf8'));
        }
        files.push({ path: f.path, previousPath: f.previousPath, status: f.status, additions: countLines(patch, '+'), deletions: countLines(patch, '-'), patch });
      }
      return files;
    },

    async getFileContent(_pr, path, sha) {
      const entry = await entryAt(sha, path);
      if (entry === null || entry.type !== 'blob' || entry.size === null || entry.size > MAX_CONTENT_BYTES) return null;
      const bytes = await blob(entry.oid);
      if (bytes.subarray(0, BINARY_SCAN_BYTES).includes(0)) return null;
      const text = new TextDecoder().decode(bytes);
      return text.length > MAX_CONTENT_CHARS ? null : text;
    },

    // As the GitHub reader: only a missing file is null; anything else is text, so that the parser refuses it.
    async getDefaultBranchFile(_pr, path) {
      const entry = await entryAt(teamCommit, path);
      if (entry === null) return null;
      if (entry.type !== 'blob' || entry.size === null || entry.size > MAX_CONTENT_BYTES) throw new LocalGitError('team_file_unreadable');
      return cutText(new TextDecoder().decode(await blob(entry.oid)), MAX_CONTENT_CHARS);
    },

    // A blob is a file, read as the team file is; a tree is a directory whose files are its direct blobs that are not links. A path
    // that is itself a link is absent: its blob is the target's name, not a file's text.
    async getDefaultBranchEntry(_pr, path) {
      const entry = await entryAt(teamCommit, path);
      if (entry === null || entry.mode === '120000') return null;
      if (entry.type === 'tree') {
        const { stdout } = await git(['ls-tree', '-z', entry.oid]);
        const files: string[] = [];
        for (const record of stdout.toString('utf8').split('\0')) {
          const m = /^([0-7]+) ([a-z]+) [0-9a-f]+\t([^]*)$/.exec(record);
          if (m !== null && m[2] === 'blob' && m[1] !== '120000') files.push(m[3]!);
        }
        return { kind: 'directory', files };
      }
      if (entry.type !== 'blob' || entry.size === null || entry.size > MAX_CONTENT_BYTES) throw new LocalGitError('team_file_unreadable');
      return { kind: 'file', text: cutText(new TextDecoder().decode(await blob(entry.oid)), MAX_CONTENT_CHARS) };
    },
  };
}

/** A local branch as the engine's pull request, its source, and whether the work tree holds changes not committed. */
export interface LocalBranch {
  info: PullRequestInfo;
  source: Source;
  uncommitted: boolean | null;   // null when the head is not HEAD
}

const MAX_DESCRIPTION_CHARS = 8000;
const NAME = /^[A-Za-z0-9_.-]+$/;

// owner/repo from the path of a remote's address: after the host of a URL, or after the first ':' of user@host:path that
// follows the host, which may be in brackets with colons of its own (user@[::1]:path).
function repositoryOf(address: string): { owner: string; repo: string } | null {
  const url = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*(\/[^]*)?$/.exec(address);
  const bracketed = /^(?:[^@/]*@)?\[[^\]]*\]/.exec(address);
  const colon = address.indexOf(':', bracketed === null ? 0 : bracketed[0].length);
  const path = url !== null ? (url[1] ?? '') : colon >= 0 ? address.slice(colon + 1) : address;
  const segments = path.replace(/\/+$/, '').replace(/\.git$/, '').split('/').filter((s) => s !== '');
  if (segments.length < 2) return null;
  const [owner, repo] = segments.slice(-2) as [string, string];
  return NAME.test(owner) && NAME.test(repo) ? { owner, repo } : null;
}

const text = (stdout: Buffer): string => stdout.toString('utf8').trim();

/**
 * The branch `head` against `base`, in the repository that holds `cwd`. Rejects with a LocalGitError: not_a_repository,
 * bad_base, bad_head, no_merge_base, or a code of the runner.
 */
export async function openLocalBranch(opts: { cwd: string; base: string; head: string; env: NodeJS.ProcessEnv }): Promise<LocalBranch> {
  const found = await createGit(opts.cwd, opts.env)(['rev-parse', '--show-toplevel'], { okCodes: [0, 128] });
  const top = text(found.stdout);
  if (found.code !== 0 || top === '') throw new LocalGitError('not_a_repository');
  const git = createGit(top, opts.env);

  const commitOf = async (ref: string, code: string): Promise<string> => {
    const r = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { okCodes: [0, 1, 128] });
    const id = text(r.stdout);
    if (r.code !== 0 || !/^[0-9a-f]{40,64}$/.test(id)) throw new LocalGitError(code);
    return id;
  };
  const baseTip = await commitOf(opts.base, 'bad_base');
  const headId = await commitOf(opts.head, 'bad_head');
  const mb = await git(['merge-base', baseTip, headId], { okCodes: [0, 1] });
  const mergeBase = text(mb.stdout);
  if (mb.code !== 0 || mergeBase === '') throw new LocalGitError('no_merge_base');

  // A branch's name, from its full name: refs/heads/<n>, or refs/remotes/<remote>/<n> for a remote git lists (the longest
  // that matches, since a remote's name may hold a slash). null for anything else.
  const remotes = text((await git(['remote'])).stdout).split('\n').filter((r) => r !== '').sort((a, b) => b.length - a.length);
  const branchOf = async (ref: string): Promise<string | null> => {
    const full = text((await git(['rev-parse', '--verify', '--symbolic-full-name', '--end-of-options', ref], { okCodes: [0, 1, 128] })).stdout);
    if (full.startsWith('refs/heads/')) return full.slice('refs/heads/'.length);
    if (!full.startsWith('refs/remotes/')) return null;
    const rest = full.slice('refs/remotes/'.length);
    const remote = remotes.find((r) => rest.startsWith(`${r}/`));
    return remote === undefined ? null : rest.slice(remote.length + 1);
  };
  const baseBranch = (await branchOf(opts.base)) ?? opts.base;
  const headBranch = (await branchOf(opts.head)) ?? text((await git(['rev-parse', '--short', headId])).stdout);

  const origin = await git(['config', '--get', 'remote.origin.url'], { okCodes: [0, 1] });
  const named = origin.code === 0 ? repositoryOf(text(origin.stdout)) : null;
  const { owner, repo } = named ?? { owner: 'local', repo: basename(top) };

  // A person's log.showSignature would run their signature program and print its words beside the messages.
  const log = await git(['log', '--no-show-signature', '--no-color', '-z', '--no-merges', '--reverse', '--format=%B', `${mergeBase}..${headId}`]);
  const messages = log.stdout.toString('utf8').split('\0').map((m) => m.trim()).filter((m) => m !== '');
  const description = cutText(messages.join('\n\n'), MAX_DESCRIPTION_CHARS);
  const author = text((await git(['log', '--no-show-signature', '--no-color', '-1', '--format=%an', headId])).stdout);

  const uncommitted = opts.head === 'HEAD'
    ? (await git(['status', '--porcelain', '-z', '--untracked-files=normal'])).stdout.length > 0
    : null;

  return {
    info: {
      ref: { service: 'github', owner, repo, number: 0 },
      title: headBranch, description, author, baseBranch, headBranch, baseSha: mergeBase, headSha: headId, draft: false, localBranch: true,
    },
    source: createLocalSource(git, baseTip),
    uncommitted,
  };
}
