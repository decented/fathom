import { describe, expect, it } from 'vitest';
import { openWithSignetHref } from './signet-link';

const URI = 'nostrconnect://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net&relay=wss%3A%2F%2Frelay.damus.io&secret=' + 'cd'.repeat(16) + '&perms=sign_event%3A4461';

describe('openWithSignetHref', () => {
  it('wraps the pairing URI in the mysignet.app link My Signet opens on the same phone', () => {
    const href = openWithSignetHref(URI);
    const url = new URL(href);
    expect(url.origin).toBe('https://mysignet.app');
    expect(url.pathname).toBe('/');
    expect(url.searchParams.get('nostrconnect')).toBe(URI);
  });

  it('keeps every relay and the secret intact through the encoding', () => {
    const inner = new URL(new URL(openWithSignetHref(URI)).searchParams.get('nostrconnect') ?? '');
    expect(inner.searchParams.getAll('relay')).toEqual(['wss://relay.primal.net', 'wss://relay.damus.io']);
    expect(inner.searchParams.get('secret')).toBe('cd'.repeat(16));
  });
});
