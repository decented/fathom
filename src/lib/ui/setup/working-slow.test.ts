import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Review R8-08: `view` is a `$derived` that is a new object on every snapshot, so an effect that reads `view.kind` runs again on every snapshot, and the
// "taking a moment" timer restarted each time: while work moved on faster than every 4 s, the hint never showed. The effect follows a derived string instead,
// which keeps its value when the stage does. The repository has no DOM test environment, so this reads the effect from the source.
const src = readFileSync(new URL('./Working.svelte', import.meta.url), 'utf8');

describe('Working: the slow hint restarts its count only when the stage changes', () => {
  it('the timer effect follows a derived stage key, not the view', () => {
    expect(src).toMatch(/const stageKey = \$derived\(view\.kind === 'working' \? view\.stage : view\.kind\);/);
    const at = src.indexOf('setTimeout(() => (slow = true)');
    expect(at).toBeGreaterThan(-1);
    const effect = src.slice(src.lastIndexOf('$effect(', at), at);
    expect(effect).toContain('void stageKey;');
    expect(effect).not.toContain('view.');
  });
});
