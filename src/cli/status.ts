// What the visto-ai command shows while a review runs: lines that stay, and under them, in a terminal, a spinner that
// names what the run waits on. Away from a terminal (CI, a pipe) a line is added after 30 seconds of quiet instead.

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const FRAME_MS = 80;
const QUIET_MS = 30_000;
const CHECK_MS = 1_000;
/** Back to the start of the line, then the line erased. */
const ERASE = `\r${String.fromCharCode(0x1b)}[2K`;

export interface StatusIo {
  spinner: boolean;                                       // stderr is a terminal that can redraw a line
  every: (ms: number, tick: () => void) => () => void;    // calls tick every ms until the function it returns is called
  clock: () => Date;
  write: (text: string) => void;                          // text, cleaned of control characters
  control: (text: string) => void;                        // written as it is: only the erase
}

export interface Status {
  /** A line that stays, as given, with its newline. */
  say(line: string): void;
  /** What the run waits on from now, as "reading files" or "waiting on the model". */
  wait(doing: string): void;
  /** The time since the status started, as m:ss. */
  elapsed(): string;
  /** Erases the spinner and ends the timer. A line said after it is still printed; nothing is drawn. */
  stop(): void;
}

/** A duration as m:ss, the minutes uncapped. */
export function minutes(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** The status of one target, its clock started now. `label` begins the lines added after a quiet. */
export function startStatus(label: string, io: StatusIo): Status {
  const start = io.clock().getTime();
  const since = (): number => io.clock().getTime() - start;
  let doing = '';
  let frame = 0;
  let drawn = false;
  let stopped = false;
  let lastSaid = start;

  const draw = (): void => {
    if (stopped || doing === '') return;
    io.control(ERASE);
    io.write(`${FRAMES[frame % FRAMES.length]!} ${doing} ${minutes(since())}`);
    drawn = true;
  };
  const erase = (): void => {
    if (!drawn) return;
    io.control(ERASE);
    drawn = false;
  };
  const tick = io.spinner
    ? (): void => {
      if (doing === '') return;
      frame += 1;
      draw();
    }
    : (): void => {
      const now = io.clock().getTime();
      if (doing === '' || now - lastSaid < QUIET_MS) return;
      io.write(`${label}: still ${doing} (${minutes(now - start)})\n`);
      lastSaid = now;
    };
  const end = io.every(io.spinner ? FRAME_MS : CHECK_MS, tick);

  return {
    say(line) {
      erase();
      io.write(line);
      lastSaid = io.clock().getTime();
      if (io.spinner) draw();
    },
    wait(next) {
      doing = next;
      if (io.spinner) draw();
    },
    elapsed: () => minutes(since()),
    stop() {
      if (stopped) return;
      stopped = true;
      end();
      erase();
    },
  };
}
