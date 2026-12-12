import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Review R10-07: a browser test's temporary folder is removed when the worker process that made it exits.
describe('e2e temporary folders', () => {
  it('are removed when the process that made them exits', () => {
    const module = fileURLToPath(new URL('./e2e/fixtures/temp-dir.ts', import.meta.url));
    const script = `import { writeFileSync } from 'node:fs'; const { tempDir } = await import(${JSON.stringify(module)});
      const a = tempDir('control'), b = tempDir('control'); writeFileSync(a + '/export.fathom', 'x'); console.log(JSON.stringify([a, b]));`;
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    const dirs = JSON.parse(run.stdout) as string[];
    expect(dirs).toHaveLength(2);
    for (const dir of dirs) { expect(dir).toMatch(/fathom-e2e-control-/); expect(existsSync(dir)).toBe(false); }
  });
});
