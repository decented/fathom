import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mirrorFallbackAsIndex } from '../scripts/spa-adapter.mjs';

// M2 plan decision 13: the build emits index.html identical to 200.html. `npm run build` runs the real adapter through this same function.
const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spa-adapter-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('mirrorFallbackAsIndex', () => {
  it('writes index.html identical to the fallback', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, '200.html'), '<!doctype html><title>app</title>');
    mirrorFallbackAsIndex(dir, '200.html');
    expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).toBe(readFileSync(path.join(dir, '200.html'), 'utf8'));
  });

  it('replaces an index.html that differs', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, '200.html'), 'fallback');
    writeFileSync(path.join(dir, 'index.html'), 'prerendered');
    mirrorFallbackAsIndex(dir, '200.html');
    expect(readFileSync(path.join(dir, 'index.html'), 'utf8')).toBe('fallback');
  });

  it('fails when the fallback was not written', () => {
    expect(() => mirrorFallbackAsIndex(tmp(), '200.html')).toThrow(/was not written/);
  });
});
