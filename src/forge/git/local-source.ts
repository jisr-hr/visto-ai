// The branch form's reader: a local repository's changes between two commits, read with git and never written.
import { execFile } from 'node:child_process';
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

// git's text from the first hunk to the next file's header, if any; null when it has no hunk.
function patchOf(text: string): string | null {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('@@'));
  if (start < 0) return null;
  const next = lines.findIndex((l, i) => i > start && l.startsWith('diff --git '));
  return lines.slice(start, next < 0 ? lines.length : next).join('\n').replace(/\n+$/, '');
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

interface Entry { type: string; oid: string; size: number | null }

/** A local branch's files and contents. `teamCommit`: the `--base` tip, where the team file is read. */
export function createLocalSource(git: Git, teamCommit: string): Source {
  async function entryAt(commit: string, path: string): Promise<Entry | null> {
    checkPath(path);
    const { stdout } = await git(['ls-tree', '-l', '-z', '--full-tree', commit, '--', path]);
    for (const record of stdout.toString('utf8').split('\0')) {
      const m = /^[0-7]+ ([a-z]+) ([0-9a-f]+) +(-|[0-9]+)\t([^]*)$/.exec(record);
      if (m !== null && m[4] === path) return { type: m[1]!, oid: m[2]!, size: m[3] === '-' ? null : Number(m[3]) };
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
  };
}
