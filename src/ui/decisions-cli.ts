// The command for a repository's approval decisions as CSV (spec "Approval shadow" 4.7): `npm run --silent decisions -- --config
// <path> --repo <owner/name> [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]`, run where the service runs. It reads the config with the
// service's own loadConfig and uses database.url and the repository's threshold; it never migrates and refuses a database without
// 0019_approval_shadow. The file goes to `out` exactly as decisionsCsv makes it, with nothing of the command's own; a refusal's or a
// failure's short code and the usage go to `err`. Its groups run at once, as no service shares its database. It writes no log line.
import { ConfigError, loadConfig, repoSettingsFor } from '../config/load.ts';
import type { DeploymentConfig } from '../config/load.ts';
import { isApplied } from '../db/migrate.ts';
import { postgresDb } from '../db/postgres.ts';
import type { Db } from '../db/types.ts';
import { codeOf } from '../shell/codes.ts';
import { decisionsCsv, rangeOf } from './decisions-export.ts';
import type { ExportRange } from './decisions-export.ts';

export interface Command { config: string; repo: string; range: ExportRange }

const USAGE = 'usage: decisions --config <path> --repo <owner/name> [--from <YYYY-MM-DD> --to <YYYY-MM-DD>]';
const NO_DATABASE = 'usage: decisions needs a database in the config';
const OPTIONS: readonly string[] = ['config', 'repo', 'from', 'to'];
/** An owner and a name as GitHub writes them, lower-cased. */
const REPOSITORY = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/;

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** The arguments; a usage error throws UsageError (its message the usage line). */
export function parseArgs(argv: string[]): Command {
  const given = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const option = argv[i]!;
    const value = argv[i + 1];
    const name = option.startsWith('--') ? option.slice(2) : '';
    // A positional, an unknown option, one given twice, or one with no value (or another option as its value).
    if (!OPTIONS.includes(name) || given.has(name) || value === undefined || value.startsWith('--')) throw new UsageError(USAGE);
    given.set(name, value);
  }
  const config = given.get('config');
  const repo = given.get('repo')?.toLowerCase();
  if (config === undefined || repo === undefined || !REPOSITORY.test(repo)) throw new UsageError(USAGE);
  // Both dates or neither: `--from` without `--to` (and the reverse) is a half range, which rangeOf refuses.
  const range = rangeOf(given.get('from') ?? null, given.get('to') ?? null);
  if (range === 'bad_request') throw new UsageError(USAGE);
  return { config, repo, range };
}

/** The file on `out`, written as it is; a refusal's or a failure's short code on `err`. The exit code. */
export async function runCommand(
  command: Command, deps: { db: Db; clock: () => Date; threshold: number; out: (text: string) => void; err: (line: string) => void },
): Promise<number> {
  try {
    if (!(await isApplied(deps.db, '0019_approval_shadow'))) {
      deps.err('not_migrated');
      return 1;
    }
    const made = await decisionsCsv(
      { db: deps.db, clock: deps.clock, threshold: deps.threshold, turn: (work) => work(), stopped: () => false }, command.repo, command.range,
    );
    if (made === 'range_too_large') {
      deps.err(made);
      return 1;
    }
    deps.out(made.csv);
    return 0;
  } catch (error) {
    // A failure is its short code alone, never its message.
    deps.err(codeOf(error));
    return 1;
  }
}

/** A config file that cannot be read is a usage error; one that is read but refused is a ConfigError. */
function readConfig(path: string, env: Record<string, string | undefined>): DeploymentConfig {
  try {
    return loadConfig(path, env);
  } catch (error) {
    const fileError = error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string' && typeof (error as NodeJS.ErrnoException).syscall === 'string';
    if (fileError) throw new UsageError('usage: cannot read --config');
    throw error;
  }
}

/** Reads the config, opens postgresDb(database.url, () => {}) (a no-op log: the command writes no log line), runs, closes. */
export async function main(
  argv: string[], env: Record<string, string | undefined>, out: (text: string) => void,
  err: (line: string) => void = (line) => { process.stderr.write(line + '\n'); },
): Promise<number> {
  let command: Command;
  let url: string;
  let threshold: number;
  try {
    command = parseArgs(argv);
    const config = readConfig(command.config, env);
    if (config.database === null) throw new UsageError(NO_DATABASE);
    url = config.database.url;
    threshold = repoSettingsFor(config, command.repo).scoreThreshold;
  } catch (error) {
    if (error instanceof UsageError) {
      err(error.message);
      return 2;
    }
    // Issues name keys and variables, never values.
    if (error instanceof ConfigError) {
      for (const issue of error.issues) err(`config: ${issue}`);
      return 2;
    }
    err(codeOf(error));
    return 1;
  }
  // The pool's own database_error lines go nowhere: nothing reaches stdout or stderr but the command's own.
  const db = postgresDb(url, () => {});
  try {
    // The close after a run is not tested in the suite, which opens no database here: the run under Docker checks it.
    return await runCommand(command, { db, clock: () => new Date(), threshold, out, err });
  } finally {
    try {
      await db.close();
    } catch {
      // a close that fails changes nothing of what was written
    }
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env, (text) => { process.stdout.write(text); }, (line) => { process.stderr.write(line + '\n'); });
}
