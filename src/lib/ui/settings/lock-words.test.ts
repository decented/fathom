import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The app lock's words say what is stored: a browser's data on the web, the app's own in the Android and desktop apps (owner's ruling, 2026-11-10). Picked by the build target, as nearby code does.
const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
/** A fresh module graph per target, the message catalogue included (what a module names is registered in the catalogue it was loaded with). */
async function wordsFor(target: string): Promise<{ lockWords: (typeof import('./lock-words'))['lockWords']; t: (typeof import('../t'))['t'] }> {
  vi.resetModules(); vi.stubEnv('VITE_FATHOM_TARGET', target);
  const [{ lockWords }, { t }] = await Promise.all([import('./lock-words'), import('../t')]); return { lockWords, t };
}

describe('lockWords picks the wording by build target', () => {
  it('the web build keeps the browser wording', async () => {
    const { lockWords, t } = await wordsFor('web');
    expect(lockWords('lock.pinProtects')).toBe('lock.pinProtects');
    expect(t(lockWords('lock.pinProtects'))).toContain("this browser's stored data");
  });
  it.each(['android', 'desktop'])('the %s app says this app\'s stored data, and names no browser', async (target) => {
    const { lockWords, t } = await wordsFor(target);
    for (const id of ['lock.pinProtects', 'about.privacy.lock', 'lock.noneNote', 'lock.biometric.unavailable'] as const) {
      expect(lockWords(id), id).not.toBe(id);
      expect(t(lockWords(id)), id).not.toMatch(/browser/i);
    }
    expect(t(lockWords('lock.pinProtects'))).toContain("this app's stored data");
    expect(t(lockWords('about.privacy.lock'))).toContain("this app's stored data");
  });
});

describe('the screens draw the lock words through lockWords', () => {
  it.each([['AppLock.svelte', ["t(lockWords('lock.pinProtects'))", "t(lockWords('lock.noneNote'))", "lockWords('lock.biometric.unavailable')"]], ['GuardianLockFirst.svelte', ["t(lockWords('lock.pinProtects'))"]], ['AboutSection.svelte', ["t(lockWords('about.privacy.lock'))"]]] as const)('%s', (file, needles) => {
    const text = source(`./${file}`);
    for (const needle of needles) expect(text, needle).toContain(needle);
  });
});
