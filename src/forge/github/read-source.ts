import type { PullRequestInfo, Source } from '../types.ts';
import { changedFilesOf, createGithubHttp, filesOf, jsonOf, ReadOnlyViolation } from './http.ts';

export { ReadOnlyViolation };

const MAX_FILE_PAGES = 30;                              // GitHub lists at most 3000 files of a pull request, 100 to a page
const MAX_CONTENT_CHARS = 2_000_000;
const BINARY_SCAN_BYTES = 8000;
const MAX_LISTED_FILE_BYTES = 2_000_000;               // a directory's file larger than this is not offered to be read

const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

// True when GitHub's answer is not a file's bytes: a file's bytes always come under the raw media type, so an answer
// under exactly application/json is a directory's listing or a submodule's description.
const isListing = (contentType: string | null): boolean => contentType?.split(';')[0]!.trim().toLowerCase() === 'application/json';

export function createGithubReadSource(opts: { token: string; fetch: typeof fetch; apiBase?: string }): Source {
  const http = createGithubHttp(opts);
  const { send } = http;
  const repoUrl = (pr: PullRequestInfo): string => http.repoUrl(pr.ref);

  // A file at a commit that is binary or too large is null: there is nothing to show. The team's
  // file on the default branch is different: only a 404 means no file, and anything else is
  // returned as text so that the parser can refuse it and every file goes to a person.
  // With `onlyFile`, a path that is not a file rejects `not_a_file`: GitHub answers a directory with the JSON list of its
  // entries and a submodule with an object, both under application/json whatever media type is asked, while a file's raw
  // bytes come under application/vnd.github.raw. A file whose own bytes are JSON is still a file.
  // The bytes and content type GitHub answers for a path; null for a 404.
  async function contents(pr: PullRequestInfo, path: string, query: string): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
    if (path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) throw new Error('github_bad_path');
    const res = await send('GET', `${repoUrl(pr)}/contents/${encodePath(path)}${query}`, 'application/vnd.github.raw+json');
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`github_${res.status}`);
    let body: ArrayBuffer;
    try {
      body = await res.arrayBuffer();
    } catch {
      throw new Error('github_network');                // the body broke while it was read
    }
    return { bytes: new Uint8Array(body), contentType: res.headers.get('content-type') };
  }

  async function readText(pr: PullRequestInfo, path: string, query: string, asText: boolean, onlyFile = false): Promise<string | null> {
    const answer = await contents(pr, path, query);
    if (answer === null) return null;
    const { bytes } = answer;
    if (!asText && bytes.subarray(0, BINARY_SCAN_BYTES).includes(0)) return null;
    const text = new TextDecoder().decode(bytes);
    if (onlyFile && isListing(answer.contentType)) throw new Error('not_a_file');
    if (text.length <= MAX_CONTENT_CHARS) return text;
    return asText ? text.slice(0, MAX_CONTENT_CHARS) : null;
  }

  return {
    async listFiles(pr) {
      const url = `${repoUrl(pr)}/compare/${encodeURIComponent(pr.baseSha)}...${encodeURIComponent(pr.headSha)}?per_page=1`;
      const res = await send('GET', url, 'application/vnd.github+json');
      if (!res.ok) throw new Error(`github_${res.status}`);
      const body = await jsonOf(res);
      try {
        return changedFilesOf(body);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'too_many_files') throw error;
      }
      // The compare stops at 300 files; the pull request's own list goes to 3000. It follows the live head,
      // not pr.headSha, which is safe: a run whose head moved is neither published nor counted by the gate.
      try {
        return filesOf(await http.paged(`${repoUrl(pr)}/pulls/${pr.ref.number}/files`, MAX_FILE_PAGES));
      } catch (error) {
        if (error instanceof Error && error.message === 'github_too_many_pages') throw new Error('too_many_files');
        throw error;
      }
    },

    async getFileContent(pr, path, sha) {
      return readText(pr, path, `?ref=${encodeURIComponent(sha)}`, false);
    },

    // With no ref, GitHub serves the repository's default branch.
    async getDefaultBranchFile(pr, path, options) {
      return readText(pr, path, '', true, options?.onlyFile === true);
    },

    // One read: under exactly application/json, an array is a directory's listing, whose entries of type file are its files (a
    // link to a file is listed as one, a link to a directory is not), less those whose listed size is over 2,000,000 bytes, so
    // that a repository's names cannot make the review download large files; any other body there is not a file. Else a file's text.
    async getDefaultBranchEntry(pr, path) {
      const answer = await contents(pr, path, '');
      if (answer === null) return null;
      const text = new TextDecoder().decode(answer.bytes);
      if (!isListing(answer.contentType)) return { kind: 'file', text: text.slice(0, MAX_CONTENT_CHARS) };
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error('not_a_file');
      }
      if (!Array.isArray(body)) throw new Error('not_a_file');
      const files: string[] = [];
      for (const item of body as unknown[]) {
        if (typeof item !== 'object' || item === null) continue;
        const { name, type, size } = item as { name?: unknown; type?: unknown; size?: unknown };
        if (type !== 'file' || typeof name !== 'string') continue;
        if (typeof size === 'number' && size > MAX_LISTED_FILE_BYTES) continue;
        files.push(name);
      }
      return { kind: 'directory', files };
    },
  };
}
