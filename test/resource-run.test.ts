import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// A real subprocess control for scripts/resource-run.py (docs/resource-limits.md; review R10-06): an interruption by any handled signal stops the command's group before the runner
// exits and its lock is released. The runner's resource readings are stubbed to plenty, so the control does not depend on how much memory the machine has free. Linux only (the
// runner is a Linux subreaper).
const runner = fileURLToPath(new URL('../scripts/resource-run.py', import.meta.url));
const wrapper = [
  'import importlib.util, sys',
  "spec = importlib.util.spec_from_file_location('resource_run', sys.argv[1])",
  'module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)',
  'module.resources = lambda: (1 << 50, 1 << 50)',
  'sys.argv = sys.argv[1:]',
  'sys.exit(module.main())',
].join('\n');
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } };
const until = async (test: () => boolean, ms: number): Promise<boolean> => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (test()) return true; return test(); };

describe.runIf(process.platform === 'linux')('resource runner interruptions', () => {
  for (const [name, number] of [['SIGHUP', 1], ['SIGQUIT', 3], ['SIGTERM', 15]] as const) {
    it(`${name} stops the command it started before the runner exits (exit ${128 + number})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'fathom-resource-run-')), lock = join(dir, 'lock'), pidFile = join(dir, 'pid');
      writeFileSync(lock, '');
      let pid = 0;
      try {
        const child = spawn('python3', ['-B', '-c', wrapper, runner, '--profile', 'checks', '--lock', lock, '--', 'sh', '-c', `echo $$ > '${pidFile}'; exec sleep 60`], { stdio: 'ignore' });
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
        expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'), 10_000)).toBe(true);
        pid = Number(readFileSync(pidFile, 'utf8'));
        expect(alive(pid)).toBe(true);
        child.kill(name);
        expect(await exited).toEqual({ code: 128 + number, signal: null });
        // The command is the runner's own child, so it is reaped before the runner exits: its pid is gone, not a zombie.
        expect(alive(pid)).toBe(false);
      } finally {
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20_000);
  }
});
