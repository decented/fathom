import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// "Open with Signet" is offered on Android only (spec 01 §2, 14 §10, 17 S16): one component carries the link, it compares the pinned build target inline so the other builds fold it away,
// and no other screen writes a link to mysignet.app itself. The built output is checked in test/signer-relays-build.
const here = new URL('.', import.meta.url).pathname;
const src = join(here, '../..');
const read = (p: string): string => readFileSync(p, 'utf8');
function svelteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? svelteFiles(p) : p.endsWith('.svelte') ? [p] : [];
  });
}

describe('the same-phone link', () => {
  const component = read(join(here, 'OpenWithSignet.svelte'));

  it('is shown only when the build target is android, compared inline', () => {
    expect(component).toMatch(/^\{#if import\.meta\.env\.VITE_FATHOM_TARGET === 'android'\}$/m);
    // Everything that makes the link sits inside that one block.
    const before = component.slice(0, component.indexOf("{#if import.meta.env.VITE_FATHOM_TARGET === 'android'}"));
    expect(before).not.toContain('openWithSignetHref(');
    expect(before).not.toContain('href=');
  });

  it('is the only screen code that builds the link, and every screen that has a pairing code uses it', () => {
    const users = svelteFiles(src).filter((f) => read(f).includes('openWithSignetHref') || read(f).includes('mysignet.app'));
    expect(users.map((f) => f.slice(src.length + 1))).toEqual(['ui/setup/OpenWithSignet.svelte']);
    const using = svelteFiles(src).filter((f) => read(f).includes('<OpenWithSignet')).map((f) => f.slice(src.length + 1)).sort();
    expect(using).toEqual(['ui/backup/ForgottenScreen.svelte', 'ui/settings/PairChild.svelte', 'ui/settings/SignerAgain.svelte', 'ui/setup/DeviceSetupPending.svelte', 'ui/setup/DeviceSetupTarget.svelte', 'ui/setup/SignIn.svelte']);
  });

  it('keeps the QR beside it wherever it appears', () => {
    for (const f of ['ui/backup/ForgottenScreen.svelte', 'ui/settings/PairChild.svelte', 'ui/settings/SignerAgain.svelte', 'ui/setup/DeviceSetupPending.svelte', 'ui/setup/DeviceSetupTarget.svelte', 'ui/setup/SignIn.svelte']) {
      expect(read(join(src, f)), f).toContain('<QrCode');
    }
  });

  it('is never a bare nostrconnect:// link', () => {
    for (const f of svelteFiles(src)) expect(read(f), f).not.toMatch(/href=\{?["'`]?nostrconnect:/);
  });
});
