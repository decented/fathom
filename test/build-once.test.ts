import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildOnce } from './e2e/fixtures/build-once';

// Review R10-03: the real-signer build is made once per Playwright run, however many workers ask for it at once (test/e2e/fixtures/real-signer-build.ts).
const dirs: string[] = [];
const temp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'fathom-build-once-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('build once per run', () => {
  it('builds once for a run and again for a new run', () => {
    const state = join(temp(), 'state'), build = vi.fn();
    buildOnce(state, 'run-1', build); buildOnce(state, 'run-1', build);
    expect(build).toHaveBeenCalledTimes(1);
    buildOnce(state, 'run-2', build);
    expect(build).toHaveBeenCalledTimes(2);
    expect(existsSync(join(state, 'lock'))).toBe(false);
  });
  it('leaves no done marker after a failed build, so the next caller tries again', () => {
    const state = join(temp(), 'state');
    expect(() => buildOnce(state, 'run', () => { throw new Error('vite failed'); })).toThrow(/vite failed/);
    expect(existsSync(join(state, 'lock'))).toBe(false);
    const build = vi.fn(); buildOnce(state, 'run', build); expect(build).toHaveBeenCalledTimes(1);
  });
  it('waits for a lock held by a live owner, and takes over one whose owner has died', () => {
    const state = join(temp(), 'state'), build = vi.fn();
    mkdirSync(join(state, 'lock'), { recursive: true }); writeFileSync(join(state, 'lock', 'owner'), '424242');
    expect(() => buildOnce(state, 'run', build, { waitMs: 300, alive: () => true })).toThrow(/still being built by process 424242/);
    expect(build).not.toHaveBeenCalled();
    buildOnce(state, 'run', build, { waitMs: 300, alive: () => false });
    expect(build).toHaveBeenCalledTimes(1);
  });
  it('builds once when several processes ask at the same moment; the others wait and build nothing', async () => {
    const root = temp(), state = join(root, 'state'), count = join(root, 'count');
    const module = fileURLToPath(new URL('./e2e/fixtures/build-once.ts', import.meta.url));
    const script = `import { appendFileSync } from 'node:fs'; const { buildOnce } = await import(${JSON.stringify(module)});
      buildOnce(${JSON.stringify(state)}, 'run', () => { appendFileSync(${JSON.stringify(count)}, 'built\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); });
      appendFileSync(${JSON.stringify(count)}, 'ready ' + process.pid + '\\n');`;
    const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise<number | null>((resolve) => {
      spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { stdio: 'ignore' }).on('exit', resolve);
    })));
    expect(codes).toEqual([0, 0, 0, 0]);
    const lines = readFileSync(count, 'utf8').trim().split('\n');
    expect(lines.filter((line) => line === 'built')).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('ready '))).toHaveLength(4);
    // Every caller returned after the build, never before it.
    expect(lines[0]).toBe('built');
  }, 30_000);
});
