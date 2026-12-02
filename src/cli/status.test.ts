import test from 'node:test';
import assert from 'node:assert/strict';
import { minutes, startStatus } from './status.ts';
import type { StatusIo } from './status.ts';

const ERASE = `\r${String.fromCharCode(0x1b)}[2K`;

interface Fake { io: StatusIo; writes: string[]; tick: () => void; advance: (ms: number) => void; every: number[]; stopped: () => boolean }

/** A clock moved by hand, a timer ticked by hand, and every write in order; `write` marks the text it was given as cleaned. */
function fake(spinner: boolean): Fake {
  let now = Date.parse('2026-01-02T03:04:05Z');
  const writes: string[] = [];
  const every: number[] = [];
  let tick = (): void => {};
  let stopped = false;
  const io: StatusIo = {
    spinner,
    every: (ms, fn) => { every.push(ms); tick = fn; return () => { stopped = true; }; },
    clock: () => new Date(now),
    write: (text) => { writes.push(`clean:${text}`); },
    control: (text) => { writes.push(text); },
  };
  return { io, writes, tick: () => { tick(); }, advance: (ms) => { now += ms; }, every, stopped: () => stopped };
}

test('minutes writes a duration as m:ss', () => {
  assert.equal(minutes(0), '0:00');
  assert.equal(minutes(999), '0:00');
  assert.equal(minutes(48_000), '0:48');
  assert.equal(minutes(61_000), '1:01');
  assert.equal(minutes(3_725_000), '62:05');
});

test('with no spinner, lines are printed as said and a line is added after 30 seconds of quiet', () => {
  const f = fake(false);
  const s = startStatus('acme/shop#7', f.io);
  assert.deepEqual(f.every, [1000]);
  s.say('acme/shop#7: reading the pull request\n');
  s.wait('reading the pull request');
  f.advance(29_000);
  f.tick();
  assert.deepEqual(f.writes, ['clean:acme/shop#7: reading the pull request\n']);
  f.advance(1_000);
  f.tick();
  f.tick();
  assert.deepEqual(f.writes.slice(1), ['clean:acme/shop#7: still reading the pull request (0:30)\n']);
  // A line said restarts the quiet.
  f.advance(20_000);
  s.wait('waiting on the model');
  s.say(`acme/shop#7: batch 1 of 2 done (${s.elapsed()})\n`);
  f.advance(29_000);
  f.tick();
  assert.equal(f.writes.length, 3);
  f.advance(1_000);
  f.tick();
  assert.deepEqual(f.writes.slice(2), ['clean:acme/shop#7: batch 1 of 2 done (0:50)\n', 'clean:acme/shop#7: still waiting on the model (1:20)\n']);
  s.stop();
  assert.ok(f.stopped());
  assert.ok(f.writes.every((w) => w.startsWith('clean:')));
});

test('with no spinner and nothing waited on, the quiet adds no line', () => {
  const f = fake(false);
  startStatus('acme/shop#7', f.io);
  f.advance(60_000);
  f.tick();
  assert.deepEqual(f.writes, []);
});

test('with a spinner, the line waited on is drawn in place, under the lines said, and erased on stop', () => {
  const f = fake(true);
  const s = startStatus('acme/shop#7', f.io);
  assert.deepEqual(f.every, [80]);
  f.tick();
  assert.deepEqual(f.writes, [], 'nothing is drawn before something is waited on');
  s.wait('reading files');
  assert.deepEqual(f.writes, [ERASE, 'clean:⠋ reading files 0:00']);
  f.advance(1_000);
  f.tick();
  assert.deepEqual(f.writes.slice(2), [ERASE, 'clean:⠙ reading files 0:01']);
  s.say('acme/shop#7: 1 changed file\n');
  assert.deepEqual(f.writes.slice(4), [ERASE, 'clean:acme/shop#7: 1 changed file\n', ERASE, 'clean:⠙ reading files 0:01']);
  s.stop();
  assert.deepEqual(f.writes.slice(8), [ERASE]);
  assert.ok(f.stopped());
  // After the stop, a line said is printed alone, and what is waited on is not drawn.
  s.wait('waiting on the model');
  s.say('acme/shop#7: done in 0:01\n');
  s.stop();
  assert.deepEqual(f.writes.slice(9), ['clean:acme/shop#7: done in 0:01\n']);
});

test('the spinner goes round its frames', () => {
  const f = fake(true);
  const s = startStatus('x', f.io);
  s.wait('waiting on the model');
  for (let i = 0; i < 10; i += 1) f.tick();
  const frames = f.writes.filter((w) => w.startsWith('clean:')).map((w) => w.slice('clean:'.length, 'clean:'.length + 1));
  assert.deepEqual(frames.join(''), '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠋');
});
