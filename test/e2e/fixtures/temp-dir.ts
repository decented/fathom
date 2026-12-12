import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Review R10-07: the browser tests' temporary folders (made exports, restore fixtures, the 5,000-fact perf export) were never removed, so each run left them on the shared,
// disk-limited machine. Each folder is now removed when the test worker that made it exits; a worker that is killed outright leaves its folders behind.
const made = new Set<string>();
let hooked = false;

/** A new, empty folder under the system temporary folder, removed when this process exits. */
export function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `fathom-e2e-${label}-`));
  made.add(dir);
  if (!hooked) {
    hooked = true;
    process.on('exit', () => { for (const each of made) { try { rmSync(each, { recursive: true, force: true }); } catch { /* best effort at exit */ } } });
  }
  return dir;
}
