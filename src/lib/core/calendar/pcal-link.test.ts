import { describe, expect, it } from 'vitest';
import { toBase64, utf8 } from '../bytes';
import { encodePcalLink, parsePcalLink, PCAL_CODE_PREFIX, type PcalLink } from './pcal-link';

const LINK: PcalLink = { pub: 'ab'.repeat(32), key: 'cd'.repeat(32), n: 3, relays: ['wss://relay.example', 'wss://other.example/path'] };
const raw = (value: unknown): string => PCAL_CODE_PREFIX + toBase64(utf8(JSON.stringify(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('private calendar code (spec 09 B.5)', () => {
  it('round-trips, carries no title, and is found in any surrounding text', () => {
    const code = encodePcalLink(LINK);
    expect(code.startsWith('fathom-calendar:')).toBe(true);
    expect(code).toMatch(/^fathom-calendar:[A-Za-z0-9_-]+$/);
    expect(parsePcalLink(code)).toEqual({ ok: true, link: LINK });
    expect(parsePcalLink(`Here's the swimming calendar:\n${code}\nsee you there`)).toEqual({ ok: true, link: LINK });
    expect(JSON.parse(atob(code.slice(16).replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - (code.length - 16) % 4) % 4)))).not.toHaveProperty('title');
  });
  it('says when there is no code at all', () => {
    expect(parsePcalLink('naddr1qqqq')).toEqual({ ok: false, reason: 'not-a-code' });
    expect(parsePcalLink('')).toEqual({ ok: false, reason: 'not-a-code' });
  });
  it('refuses anything out of bounds, whole', () => {
    const bad = [
      { ...LINK, v: 1, title: 'x' },
      { v: 2, pub: LINK.pub, key: LINK.key, n: 3, relays: LINK.relays },
      { v: 1, pub: 'AB'.repeat(32), key: LINK.key, n: 3, relays: LINK.relays },
      { v: 1, pub: LINK.pub, key: 'cd'.repeat(31), n: 3, relays: LINK.relays },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 0, relays: LINK.relays },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 1.5, relays: LINK.relays },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 1_000_000_000, relays: LINK.relays },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 3, relays: [] },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 3, relays: ['wss://a.example', 'wss://b.example', 'wss://c.example', 'wss://d.example'] },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 3, relays: ['ws://plain.example'] },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 3, relays: ['wss://relay.example/'] },
      { v: 1, pub: LINK.pub, key: LINK.key, n: 3, relays: ['wss://relay.example', 'wss://relay.example'] },
    ];
    for (const value of bad) expect(parsePcalLink(raw(value))).toEqual({ ok: false, reason: 'invalid' });
    expect(parsePcalLink('fathom-calendar:')).toEqual({ ok: false, reason: 'invalid' });
    expect(parsePcalLink('fathom-calendar:!!!')).toEqual({ ok: false, reason: 'invalid' });
    expect(parsePcalLink('fathom-calendar:' + 'A'.repeat(2001))).toEqual({ ok: false, reason: 'invalid' });
    expect(parsePcalLink('x'.repeat(8193))).toEqual({ ok: false, reason: 'invalid' });
    expect(() => encodePcalLink({ ...LINK, relays: [] })).toThrow();
  });
});
