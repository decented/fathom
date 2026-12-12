import { readFileSync } from 'node:fs';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import { namesProjectRunRelay } from '../../../../scripts/signer-relays-check.mjs';

// Position gap 3 (§3 of the project's position record, an unreviewed draft kept out of this repository): the Android trial notice on the welcome screen names the servers the app contacts before anything is chosen. The signer
// relays are the build's own list (stood in by a private one here, so a literal in the wording would show); the family's servers are the family's choice.
vi.mock('../../app/signer-relays', () => ({ SIGNER_RELAYS: ['wss://signer-one.example', 'wss://signer-two.example:8443'] }));

import TrialNotice from './TrialNotice.svelte';

const flat = (body: string): string => body.replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const catalogue = JSON.parse(readFileSync('messages/android/en-GB.json', 'utf8')) as Record<string, string>;

describe('the Android trial notice names its servers', () => {
  it('scope: says the relays and media servers the family chooses, not "your family\'s servers" in general words', () => {
    const out = flat(render(TrialNotice, { props: {} }).body);
    expect(out).toContain('family sync through the relays and media servers your family chooses');
    expect(out).not.toMatch(/your family.s servers/);
  });

  it('signers: lists the build\'s signer relays, read at render time, and points to Settings, About', () => {
    const out = flat(render(TrialNotice, { props: { kind: 'signers' } }).body);
    expect(out).toContain('wss://signer-one.example, wss://signer-two.example:8443');
    expect(out).toContain('If you sign in to My Signet through relays, Fathom contacts');
    expect(out).toContain('Settings, About, says what is sent where.');
  });

  it('uses the child disclosure for the same-device sign-in link while preserving the information about its code', () => {
    const words = flat(render(TrialNotice, { props: { kind: 'signetLink', role: 'child' } }).body);
    expect(words).toContain('confidential one-time code');
    expect(words).not.toMatch(/private|secret|only you/i);
    expect(flat(render(TrialNotice, { props: { kind: 'signetLink', role: 'guardian' } }).body)).toBe(catalogue['where.signetLink']);
  });

  it('says what the link really carries: the public session key (the signer relays see it too) and the app\'s name and address, not "a temporary key"', () => {
    for (const role of ['guardian', 'child'] as const) {
      const words = flat(render(TrialNotice, { props: { kind: 'signetLink', role } }).body);
      expect(words).toContain('the public key this device uses for this session (the signer relays see it too)');
      expect(words).toContain("the app's name and address");
      expect(words).not.toMatch(/temporary key/);
    }
  });

  it('the welcome screen shows it, in the Android build only', () => {
    const page = source('../../../routes/setup/+page.svelte');
    expect(page).toMatch(/import\.meta\.env\.VITE_FATHOM_TARGET === 'android'\}<TrialNotice \/><TrialNotice kind="signers" \/>\{\/if\}/);
  });
});

describe('no host is written into the code or the messages', () => {
  const HOST = /(?:wss?|https?):\/\/|\b(?:relay|cdn|blossom)\.[a-z0-9-]+\.[a-z]{2,}\b/i;
  // The relay the project runs is held as a hash (scripts/signer-relays-check.mjs), so it is found by that.
  const namesHost = (text: string): boolean => HOST.test(text) || namesProjectRunRelay(text);
  it('the Android catalogue names no relay or media host (mysignet.app is the same-phone link, not a relay)', () => {
    const hosts = Object.entries(catalogue).filter(([key, value]) => key !== '$schema' && namesHost(value));
    expect(hosts).toEqual([]);
  });
  it.each(['TrialNotice.svelte', '../settings/WhereDataGoes.svelte', '../../../routes/setup/+page.svelte'])('%s has no relay literal', (file) => {
    expect(namesHost(source(file))).toBe(false);
  });
  it('the signers line takes the relays as an input', () => {
    expect(catalogue['trial.signers']).toContain('{relays}');
  });
});
