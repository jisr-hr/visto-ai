// The setup wizard's terminal and folder: a typed line, hidden when it is a secret, and the files it writes.
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fillFile, reserveFile } from '../forge/github/create-app.ts';

export interface PromptStreams {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream;
  /** Called on Ctrl-C at the prompt, once the terminal is left as it was found: the command's stop path. */
  interrupt(): void;
}

/**
 * Asks the question, a space after it, and answers the typed line; null when the input closed (Ctrl-D) or Ctrl-C was pressed.
 * A secret answer is not echoed: what readline writes while it is typed is dropped, and a newline is printed once it ends.
 */
export async function askLine(question: string, opts: { secret: boolean }, streams: PromptStreams): Promise<string | null> {
  let muted = false;
  const shown = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      if (!muted) streams.output.write(chunk);
      done();
    },
  });
  // On a terminal readline reads key by key in raw mode, which keeps typed keys off the screen until it echoes them; close ends raw mode.
  const rl = createInterface({ input: streams.input, output: shown, terminal: streams.input.isTTY === true, historySize: 0 });
  let interrupted = false;
  rl.on('SIGINT', () => {
    interrupted = true;
    rl.close();
  });
  const closed = new Promise<null>((resolve) => { rl.once('close', () => { resolve(null); }); });
  let answer: string | null = null;
  try {
    const typed = new Promise<string>((resolve) => {
      rl.question(`${question} `, (line) => {
        // Muted at once: readline goes on reading the rest of a pasted chunk, perhaps the next secret, before the answer is awaited.
        muted = true;
        resolve(line);
      });
    });
    muted = opts.secret;
    answer = await Promise.race([typed, closed]);
    return answer;
  } finally {
    muted = false;
    // The muted line end of a secret, or a prompt left open by Ctrl-D or Ctrl-C: what is printed next starts a line.
    if (opts.secret || answer === null) streams.output.write('\n');
    rl.close();
    if (interrupted) streams.interrupt();
  }
}

/** Creates the folder, not recursively; false when it exists or cannot be made. */
export function makeFolder(path: string): boolean {
  try {
    fs.mkdirSync(path, { mode: 0o755 });
    return true;
  } catch {
    return false;
  }
}

/** Writes a new file, never over one; a secret file is readable and writable by this user only. Throws when it cannot. */
export function writeSetupFile(path: string, text: string, secret: boolean): void {
  if (!secret) {
    fs.writeFileSync(path, text, { flag: 'wx' });
    return;
  }
  const fd = reserveFile(path);
  if (fd === null) throw new Error('file_exists');
  fillFile(fd, path, text);
}

/** Removes the folder and all it holds. */
export function removeFolder(path: string): void {
  fs.rmSync(path, { recursive: true, force: true });
}
