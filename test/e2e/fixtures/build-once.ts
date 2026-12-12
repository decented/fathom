import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Review R10-03: three spec files build the same folder from their beforeAll, in parallel workers, and the static adapter empties that folder first, so one worker's build pulled the files
// from under another worker's pages. This runs a build once per Playwright run, however many workers ask at once; the others wait for it and use what it made.

/** The Playwright run this process belongs to. Workers are forked by the runner, so they share its pid; on Linux its start time tells a later run that reuses the pid apart. */
export function playwrightRunId(): string {
  let started = '';
  try { const stat = readFileSync(`/proc/${process.ppid}/stat`, 'utf8'); started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? ''; } catch { /* not Linux */ }
  return `${process.ppid}:${started}`;
}

const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const read = (file: string): string => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Runs `build` unless it has already finished for `run`. `state` holds a `lock` folder (made atomically; it names its owner's pid) and a `done` file (the run it was made for, written
 * last). A caller that finds the lock held waits for it, up to `waitMs`. A lock whose owner has died, or that never named one within 10 s, is taken over; a build that failed leaves no
 * `done`, so the next caller tries again. Not covered: two waiters that find the same dead owner at the same moment can both take over (one would remove the other's fresh lock).
 */
export function buildOnce(state: string, run: string, build: () => void, options: { waitMs?: number; alive?: (pid: number) => boolean } = {}): void {
  const { waitMs = 600_000, alive = pidAlive } = options;
  mkdirSync(state, { recursive: true });
  const lock = join(state, 'lock'), owner = join(lock, 'owner'), done = join(state, 'done'), end = Date.now() + waitMs;
  for (;;) {
    if (read(done) === run) return;
    try { mkdirSync(lock); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(read(owner));
      let age = 0; try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; }
      if (pid > 0 ? !alive(pid) : age > 10_000) { rmSync(lock, { recursive: true, force: true }); continue; }
      if (Date.now() > end) throw new Error(`build once: ${state} is still being built by process ${pid || 'unknown'} after ${waitMs} ms`);
      pause(200); continue;
    }
    try {
      writeFileSync(owner, String(process.pid));
      if (read(done) === run) return;
      rmSync(done, { force: true });
      build();
      writeFileSync(done, run);
    } finally { rmSync(lock, { recursive: true, force: true }); }
    return;
  }
}
