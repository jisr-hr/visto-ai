import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { askLine, makeFolder, removeFolder, writeSetupFile } from './terminal.ts';

const ETX = String.fromCharCode(0x03);   // Ctrl-C
const EOT = String.fromCharCode(0x04);   // Ctrl-D

/** An input that records each raw mode it is put in, as a terminal's does. */
function terminalInput(): { input: PassThrough & { isTTY: boolean; setRawMode(on: boolean): void }; modes: boolean[] } {
  const modes: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode(on: boolean) { modes.push(on); return input; },
  });
  return { input, modes };
}

function collected(): { output: PassThrough; text: () => string } {
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (c: Buffer) => { chunks.push(c.toString('utf8')); });
  return { output, text: () => chunks.join('') };
}

const never = (): void => { assert.fail('no interrupt was expected'); };

test('a plain answer is the typed line, after the question and a space', async () => {
  const input = new PassThrough();
  const { output, text } = collected();
  const answer = askLine('The app name:', { secret: false }, { input, output, interrupt: never });
  input.write('Visto AI Acme\n');
  assert.equal(await answer, 'Visto AI Acme');
  assert.equal(text(), 'The app name: ');
});

test('a secret answer on a terminal is not echoed, and a newline ends it', async () => {
  const { input, modes } = terminalInput();
  const { output, text } = collected();
  const answer = askLine('The model key:', { secret: true }, { input, output, interrupt: never });
  input.write('sk-invented-key-987\r');
  assert.equal(await answer, 'sk-invented-key-987');
  // readline places the cursor with escape codes around the question on a terminal.
  assert.ok(text().includes('The model key: '), JSON.stringify(text()));
  assert.ok(!text().includes('sk-invented'), JSON.stringify(text()));
  assert.ok(text().endsWith('\n'), JSON.stringify(text()));
  // Raw mode, which keeps the typed key off the screen, is left as it was found.
  assert.deepEqual(modes.at(-1), false);
});

test('a plain answer on a terminal is echoed', async () => {
  const { input } = terminalInput();
  const { output, text } = collected();
  const answer = askLine('The app name:', { secret: false }, { input, output, interrupt: never });
  input.write('acme\r');
  assert.equal(await answer, 'acme');
  assert.ok(text().includes('acme'), JSON.stringify(text()));
});

test('a secret pasted in the same chunk as a plain answer is not echoed', async () => {
  const { input } = terminalInput();
  const { output, text } = collected();
  const answer = askLine('The base URL:', { secret: false }, { input, output, interrupt: never });
  input.write('\nsk-SECRETKEY\n');
  assert.equal(await answer, '');
  assert.ok(text().includes('The base URL: '), JSON.stringify(text()));
  assert.ok(!text().includes('SECRETKEY'), JSON.stringify(text()));
});

test('closed input answers null', async () => {
  const input = new PassThrough();
  const { output, text } = collected();
  const answer = askLine('The app name:', { secret: false }, { input, output, interrupt: never });
  input.end();
  assert.equal(await answer, null);
  // What is printed next starts its own line.
  assert.equal(text(), 'The app name: \n');
});

test('Ctrl-D at a secret prompt answers null and leaves the terminal usable', async () => {
  const { input, modes } = terminalInput();
  const { output, text } = collected();
  const answer = askLine('The model key:', { secret: true }, { input, output, interrupt: never });
  input.write(EOT);
  assert.equal(await answer, null);
  assert.deepEqual(modes.at(-1), false);
  assert.ok(text().endsWith('\n'), JSON.stringify(text()));
});

test('Ctrl-C at a prompt takes the stop path, after the terminal is left usable', async () => {
  const { input, modes } = terminalInput();
  const { output } = collected();
  const seen: boolean[] = [];
  const answer = askLine('The model key:', { secret: true }, { input, output, interrupt: () => { seen.push(modes.at(-1) ?? true); } });
  input.write(`sk-half${ETX}`);
  assert.equal(await answer, null);
  assert.deepEqual(seen, [false]);
});

test('the folder is made once, and removed with all it holds', () => {
  const root = mkdtempSync(join(tmpdir(), 'visto-setup-'));
  try {
    const folder = join(root, 'visto-ai');
    assert.equal(makeFolder(folder), true);
    assert.equal(makeFolder(folder), false);
    assert.equal(makeFolder(join(root, 'no', 'such')), false);
    writeSetupFile(join(folder, 'compose.yml'), 'services: {}\n', false);
    removeFolder(folder);
    assert.throws(() => statSync(folder));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a secret file is readable by its owner only; no file is written over', () => {
  const root = mkdtempSync(join(tmpdir(), 'visto-setup-'));
  try {
    writeSetupFile(join(root, '.env'), 'MODEL_KEY=sk-invented-key-987\n', true);
    assert.equal(statSync(join(root, '.env')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'MODEL_KEY=sk-invented-key-987\n');
    writeSetupFile(join(root, 'config.yml'), 'a: 1\n', false);
    assert.equal(readFileSync(join(root, 'config.yml'), 'utf8'), 'a: 1\n');
    assert.throws(() => { writeSetupFile(join(root, 'config.yml'), 'b: 2\n', false); });
    assert.throws(() => { writeSetupFile(join(root, '.env'), 'X=1\n', true); });
    writeFileSync(join(root, 'kept'), 'kept\n');
    assert.throws(() => { writeSetupFile(join(root, 'kept'), 'X=1\n', true); });
    assert.equal(readFileSync(join(root, 'kept'), 'utf8'), 'kept\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
