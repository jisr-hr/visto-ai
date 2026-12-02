// Test helper: a git repository in a temporary folder. Imported only by tests.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Repo {
  dir: string;                 // the work tree's top folder
  env: NodeJS.ProcessEnv;      // what every fixture call runs with; tests give it to the code under test too
  git(...args: string[]): string;
  write(path: string, content: string | Buffer): void;
  commit(message: string): string;   // stages everything; the new commit's full id
  done(): void;
}

/** A repository on branch main, with no commit yet. A person's own git settings never reach it. */
export function makeRepo(): Repo {
  const root = mkdtempSync(join(tmpdir(), 'visto-git-'));
  const dir = join(root, 'work');
  const home = join(root, 'home');
  mkdirSync(dir);
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Dev One',
    GIT_AUTHOR_EMAIL: 'dev-one@example.com',
    GIT_COMMITTER_NAME: 'Dev One',
    GIT_COMMITTER_EMAIL: 'dev-one@example.com',
  };
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trimEnd();
  git('init', '-q', '-b', 'main');
  // Git tidies a repository in the background after a commit; done() would then race it and fail with ENOTEMPTY.
  git('config', 'gc.auto', '0');
  git('config', 'maintenance.auto', 'false');
  return {
    dir,
    env,
    git,
    write(path, content) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    },
    commit(message) {
      git('add', '-A');
      git('commit', '-q', '--no-verify', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    done() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}
