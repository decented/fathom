import * as nip19 from 'nostr-tools/nip19';
import { getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { canonicalCommunityRelay, parseCommunityLink } from './community-link';

const publisher = getPublicKey(new Uint8Array(32).fill(7));
const naddr = (relays: string[] | undefined, over: Partial<nip19.AddressPointer> = {}) =>
  nip19.naddrEncode({ kind: 31924, pubkey: publisher, identifier: 'home-ed', ...(relays ? { relays } : {}), ...over });

describe('community follow link', () => {
  it('reads a bare naddr, a nostr: link, and one inside pasted text or an address', () => {
    const code = naddr(['wss://relay.example.com/', 'wss://two.example.com/path']);
    const expected = { ok: true, link: { publisher, identifier: 'home-ed', relays: ['wss://relay.example.com', 'wss://two.example.com/path'] } };
    expect(parseCommunityLink(code)).toEqual(expected);
    expect(parseCommunityLink(`nostr:${code}`)).toEqual(expected);
    expect(parseCommunityLink(`Join us! https://example.org/c/${code}?x=1 see you there`)).toEqual(expected);
  });

  it('keeps only wss relays without credentials or fragment, de-duplicated, at most three', () => {
    const code = naddr([
      'ws://plain.example.com', 'https://web.example.com', 'wss://user:pw@secret.example.com', 'wss://frag.example.com/#x',
      'wss://a.example.com/', 'wss://a.example.com', 'wss://b.example.com', 'wss://c.example.com', 'wss://d.example.com',
    ]);
    expect(parseCommunityLink(code)).toEqual({
      ok: true,
      link: { publisher, identifier: 'home-ed', relays: ['wss://a.example.com', 'wss://b.example.com', 'wss://c.example.com'] },
    });
  });

  it('refuses a link that names no usable relay', () => {
    expect(parseCommunityLink(naddr(undefined))).toEqual({ ok: false, reason: 'no-relays' });
    expect(parseCommunityLink(naddr(['ws://plain.example.com', 'wss://u:p@x.example.com']))).toEqual({ ok: false, reason: 'no-relays' });
  });

  it('refuses other kinds, other codes and plain text', () => {
    expect(parseCommunityLink(naddr(['wss://r.example.com'], { kind: 30023 }))).toEqual({ ok: false, reason: 'not-a-calendar' });
    expect(parseCommunityLink(nip19.npubEncode(publisher))).toEqual({ ok: false, reason: 'not-a-calendar' });
    expect(parseCommunityLink('hello there')).toEqual({ ok: false, reason: 'not-a-calendar' });
    expect(parseCommunityLink('')).toEqual({ ok: false, reason: 'not-a-calendar' });
  });

  it('refuses damaged or oversized input', () => {
    const code = naddr(['wss://r.example.com']);
    expect(parseCommunityLink(code.slice(0, -3))).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCommunityLink(`${code.slice(0, -1)}${code.endsWith('q') ? 'p' : 'q'}`)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCommunityLink('x'.repeat(9000))).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCommunityLink(naddr(['wss://r.example.com'], { identifier: 'y'.repeat(600) }))).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCommunityLink(naddr(['wss://r.example.com'], { identifier: '' }))).toEqual({ ok: false, reason: 'invalid' });
    expect(parseCommunityLink(`naddr1${'q'.repeat(2500)}`)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('canonicalises a relay address the way the device keeps relays', () => {
    expect(canonicalCommunityRelay('wss://Relay.Example.com:443/')).toBe('wss://relay.example.com');
    expect(canonicalCommunityRelay('wss://relay.example.com:8443/nostr?x=1')).toBe('wss://relay.example.com:8443/nostr?x=1');
    for (const bad of ['', ' wss://a.example.com', 'wss://a.example.com ', 'ws://a.example.com', 'wss://a@b.example.com', 'wss://a.example.com#f', 'wss://', 7, null])
      expect(canonicalCommunityRelay(bad)).toBeUndefined();
    expect(canonicalCommunityRelay(`wss://a.example.com/${'x'.repeat(600)}`)).toBeUndefined();
  });
});
