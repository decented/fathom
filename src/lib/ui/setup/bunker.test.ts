import { describe, expect, it } from 'vitest';
import { bunkerRelays, checkBunkerLink } from './bunker';

const KEY = 'ab'.repeat(32);
const ALLOWED = ['wss://nos.lol'];
const link = (...relays: string[]) => `bunker://${KEY}?${relays.map((r) => `relay=${encodeURIComponent(r)}`).join('&')}&secret=s3`;

describe('a pasted bunker link (14 §2: connections only to the signer relays)', () => {
  it('reads the relays it names', () => {
    expect(bunkerRelays(link('wss://nos.lol', 'wss://relay.example'))).toEqual(['wss://nos.lol', 'wss://relay.example']);
    expect(bunkerRelays(`bunker://${KEY}`)).toEqual([]);
  });

  it('is accepted on a signer relay, whatever the case or a trailing slash, and when one of several relays is allowed', () => {
    expect(checkBunkerLink(link('wss://nos.lol'), ALLOWED)).toEqual({ ok: true });
    expect(checkBunkerLink(` ${link('WSS://Nos.lol/')} `, ALLOWED)).toEqual({ ok: true });
    expect(checkBunkerLink(link('wss://relay.example', 'wss://nos.lol'), ALLOWED)).toEqual({ ok: true });
  });

  it('is refused, naming the relay, when none of its relays is a signer relay', () => {
    expect(checkBunkerLink(link('wss://relay.example'), ALLOWED)).toEqual({ ok: false, reason: 'relay', relay: 'wss://relay.example' });
    expect(checkBunkerLink(`bunker://${KEY}`, ALLOWED)).toEqual({ ok: false, reason: 'relay', relay: '' });
  });

  it('is refused when it is not a bunker link at all', () => {
    expect(checkBunkerLink('nostrconnect://x?relay=wss%3A%2F%2Fnos.lol', ALLOWED)).toEqual({ ok: false, reason: 'not-bunker' });
    expect(checkBunkerLink('', ALLOWED)).toEqual({ ok: false, reason: 'not-bunker' });
  });
});
