// `visto-ai setup`: asks for a deployment's settings, creates the GitHub App in the browser and writes a folder that runs the service.
import { join } from 'node:path';
import { runFlow } from '../forge/github/create-app.ts';
import type { FlowIo } from '../forge/github/create-app.ts';
import { checkAppName, checkBaseUrl, checkDatabaseUrl, checkModel, checkOrg, checkPublicUrl, checkSecretValue, webhookUrlOf } from './setup-answers.ts';
import type { Checked } from './setup-answers.ts';
import { nextSteps, setupFiles } from './setup-files.ts';
import type { SetupAnswers } from './setup-files.ts';

/** What the wizard needs from the machine it runs on. */
export interface SetupIo extends FlowIo {
  cwd: string;
  /** The input is a terminal a person types in. */
  interactive: boolean;
  /** Answers the typed line, or null when the input closed. A secret answer is typed without echo. */
  ask(question: string, opts: { secret: boolean }): Promise<string | null>;
  /** Creates the folder, not recursively; false when it exists or cannot be made. */
  makeFolder(path: string): boolean;
  writeFile(path: string, text: string, secret: boolean): void;
  /** Removes the folder and all it holds. */
  removeFolder(path: string): void;
}

const FOLDER = 'visto-ai';

/** Null when the input closed. */
type Ask = (question: string, check: (text: string) => Checked, secret?: boolean) => Promise<string | null>;

function checkYesNo(text: string): Checked {
  const answer = text.trim().toLowerCase();
  if (answer === '' || answer === 'n' || answer === 'no') return { value: 'n' };
  if (answer === 'y' || answer === 'yes') return { value: 'y' };
  return { problem: 'Answer y or n.' };
}

/** The questions in order; null when the input closed at one of them. */
async function askAnswers(ask: Ask): Promise<SetupAnswers | null> {
  const publicUrl = await ask('The public address GitHub will reach this service at (https://...):', checkPublicUrl);
  if (publicUrl === null) return null;
  const appName = await ask('The GitHub App\'s name:', checkAppName);
  if (appName === null) return null;
  const org = await ask('The organisation that will own the app (empty for your own account):', checkOrg);
  if (org === null) return null;
  const model = await ask('The model id (for example vendor/model-a):', checkModel);
  if (model === null) return null;
  const baseUrl = await ask('The endpoint base URL (empty for OpenRouter):', checkBaseUrl);
  if (baseUrl === null) return null;
  const modelKey = await ask('The model key (not shown as you type):', checkSecretValue, true);
  if (modelKey === null) return null;
  const own = await ask('Do you already run Postgres? (y/N)', checkYesNo);
  if (own === null) return null;
  let database: SetupAnswers['database'] = { own: false };
  if (own === 'y') {
    const url = await ask('Its database URL, postgres://... (not shown as you type):', checkDatabaseUrl, true);
    if (url === null) return null;
    database = { own: true, url };
  }
  return { publicUrl, appName, org: org === '' ? null : org, model, baseUrl, modelKey, database };
}

/** Runs the wizard and answers the exit code: 0 written, 2 refused before anything, 1 failed, 130 stopped. */
export async function runSetup(opts: { port: number; host: string }, io: SetupIo): Promise<number> {
  if (!io.interactive) {
    io.out('visto-ai setup asks questions: run it in a terminal. Nothing was done.');
    return 2;
  }
  const folder = join(io.cwd, FOLDER);
  if (!io.makeFolder(folder)) {
    io.out(`The folder ${folder} exists or cannot be created: nothing was done.`);
    return 2;
  }
  let written = false;
  let removed = false;
  const remove = (): void => {
    if (written || removed) return;
    removed = true;
    io.removeFolder(folder);
  };
  // The one stop handler: the real one exits right after it, so the flow's own is kept here and called from it.
  let flowStop: (() => void) | undefined;
  io.onStop(() => {
    if (flowStop !== undefined) flowStop();
    else remove();
  });
  try {
    const ask: Ask = async (question, check, secret = false) => {
      for (;;) {
        const text = await io.ask(question, { secret });
        if (text === null) return null;
        const checked = check(text);
        if ('value' in checked) return checked.value;
        io.out(checked.problem);
      }
    };
    const answers = await askAnswers(ask);
    if (answers === null) {
      remove();
      io.out('The input closed: the folder was removed and nothing was created.');
      return 130;
    }
    const dbPassword = io.random();
    const flowIo: FlowIo = {
      out: (line) => { io.out(line); }, fetch: io.fetch, sleep: (ms) => io.sleep(ms), random: () => io.random(),
      listen: (handler, at) => io.listen(handler, at),
      onStop: (handler) => { flowStop = handler; },
    };
    let steps: string[] = [];
    let names: string[] = [];
    const exit = await runFlow({
      webhookUrl: webhookUrlOf(answers.publicUrl), name: answers.appName, org: answers.org, port: opts.port, host: opts.host,
      deliver: (app) => {
        const files = setupFiles(answers, app, dbPassword);
        for (const file of files) io.writeFile(join(folder, file.name), file.text, file.secret);
        written = true;
        names = files.map((f) => f.name);
        steps = nextSteps(answers, app, FOLDER);
      },
      cleanUp: remove,
    }, flowIo);
    if (exit !== 0) return exit;
    io.out(`Wrote ${names.join(', ')} in ${FOLDER}/. Next:`);
    for (const line of steps) io.out(line);
    return 0;
  } catch (error) {
    remove();
    throw error;
  }
}
