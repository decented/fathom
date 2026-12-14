import { describe, expect, it } from 'vitest';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { checkForm, linesOf, problemText, storageProblem, SUGGESTED_MEDIA, SUGGESTED_RELAYS, textOf } from './storage-form';

describe('storage form (spec 05 §1)', () => {
  it('reads one address per line, ignoring blanks and spaces', () => {
    expect(linesOf(' wss://a.example \r\n\r\n  \nwss://b.example\n')).toEqual(['wss://a.example', 'wss://b.example']);
    expect(linesOf(textOf(['x', 'y']))).toEqual(['x', 'y']);
  });

  it('the suggested starting list is two or more wss relays and https media servers, all usable', () => {
    expect(SUGGESTED_RELAYS.length).toBeGreaterThanOrEqual(2);
    expect(SUGGESTED_RELAYS.every((r) => r.startsWith('wss://'))).toBe(true);
    expect(SUGGESTED_MEDIA.length).toBeGreaterThan(0);
    expect(SUGGESTED_MEDIA.every((m) => m.startsWith('https://'))).toBe(true);
    // the shipped defaults pass the same check the form applies
    expect(checkForm(browserEndpointCodec, textOf(SUGGESTED_RELAYS), textOf(SUGGESTED_MEDIA)).problem).toBeNull();
  });

  // Spec 05 §1 and 17 P2, M5 task 10a: the list the app pre-fills. It only ever fills the form for a family that turns sync on; a saved family record keeps the family's own list.
  it('pins the suggested servers: three relays that take a 360 KB event, one with no NIP-77, and two media servers', () => {
    expect(SUGGESTED_RELAYS).toEqual(['wss://relay.primal.net', 'wss://relay.ditto.pub', 'wss://relay.illuminodes.com']);
    expect(SUGGESTED_MEDIA).toEqual(['https://blossom.ditto.pub', 'https://blossom.yakihonne.com']);
    // Spec 05 §1 recommends at least 3 relays and 2 media servers; relay.primal.net (NIP-77 disabled) and relay.illuminodes.com (none) keep catch-up working by paging.
    expect(SUGGESTED_RELAYS.length).toBeGreaterThanOrEqual(3);
    expect(SUGGESTED_MEDIA.length).toBeGreaterThanOrEqual(2);
    expect(SUGGESTED_RELAYS).toContain('wss://relay.primal.net');
    expect(new Set(SUGGESTED_RELAYS).size).toBe(SUGGESTED_RELAYS.length);
  });

  it('does not suggest the relays that failed the 360 KB test (17 P2)', () => {
    for (const gone of ['nos.lol', 'nostr.oxtr.dev']) expect(SUGGESTED_RELAYS.join(' ')).not.toContain(gone);
  });

  it('accepts a valid form as a mode-2 input', () => {
    expect(checkForm(browserEndpointCodec, 'wss://a.example\nwss://b.example', 'https://m.example')).toEqual({ input: { mode: 2, relays: ['wss://a.example', 'wss://b.example'], media: ['https://m.example'] }, problem: null });
  });

  it('accepts one relay: a family can keep everything on its own (05 §1)', () => {
    expect(checkForm(browserEndpointCodec, 'wss://a.example', '')).toEqual({ input: { mode: 2, relays: ['wss://a.example'], media: [] }, problem: null });
  });

  it('names the first thing wrong, with the address where there is one', () => {
    expect(checkForm(browserEndpointCodec, ' \n', '').problem).toEqual({ id: 'storage.form.tooFewRelays' });
    expect(checkForm(browserEndpointCodec, 'wss://a.example\nhttp://b.example', '').problem).toEqual({ id: 'storage.form.invalidRelay', address: 'http://b.example' });
    expect(checkForm(browserEndpointCodec, 'wss://a.example\nwss://b.example', 'https://m.example/x').problem).toEqual({ id: 'storage.form.invalidMedia', address: 'https://m.example/x' });
    expect(problemText({ id: 'storage.form.invalidRelay', address: 'http://b.example' })).toContain('http://b.example');
    expect(problemText({ id: 'storage.form.tooFewRelays' })).toBe('Enter at least one relay.');
  });

  it('maps the flow\'s refusals to words, with a plain fallback', () => {
    expect(storageProblem('not-managing-guardian').id).toBe('family.begin.notManaging');
    expect(storageProblem('read-only').id).toBe('sync.readOnly');
    expect(storageProblem('finishing-restore').id).toBe('restore.finishing.held');
    expect(storageProblem('unsupported-mode').id).toBe('storage.form.unsupported');
    expect(storageProblem('anything else').id).toBe('family.begin.generic');
  });
});
