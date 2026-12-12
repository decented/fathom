import { describe, expect, it } from 'vitest';
import { fromBase64, toBase64 } from '../bytes';
import { encryptFactContent } from '../crypto/fact-cipher';
import { epochId, tierKey } from '../keys/vault';
import type { FactContent } from '../facts/content';
import { insecureSeededRng } from '../ports';
import { verifySignedEvent } from './event';
import { KIND_FACT, newDeviceKey, signFactEvent } from './fact-event';
import { canRead, openFact, sealFact } from './seal';

const ROOT = '12'.repeat(32);
const TIER = '34'.repeat(16);
const EPOCH = epochId(1, ROOT);
const KEY = tierKey(ROOT, EPOCH, TIER);
const DEVICE = newDeviceKey(insecureSeededRng('seal-device'));
const CONTENT: FactContent = { v: 1, l: '5', type: 'entry', item: '56'.repeat(16), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Built a raft' } };
// A lookup hands out a copy the caller owns (and zeroes), as the key ring's does.
const keyFor = (t: string, e: string) => (t === TIER && e === EPOCH ? KEY.slice() : null);

function seal(content = CONTENT) {
  return sealFact({ key: DEVICE, tierId: TIER, epochId: EPOCH, tierKey: KEY, content, counter: 3, createdAt: 1_700_000_000, rng: insecureSeededRng('seal') });
}

describe('sealFact / openFact', () => {
  it('round-trips and wires tier, device and counter together', () => {
    const ev = seal();
    expect(ev.kind).toBe(KIND_FACT);
    expect(ev.pubkey).toBe(DEVICE.pubkey);
    const r = openFact(ev, keyFor);
    expect(r).toEqual({
      ok: true,
      fact: { id: ev.id, author: DEVICE.pubkey, tierId: TIER, epochId: EPOCH, counter: 3, createdAt: 1_700_000_000, content: CONTENT },
    });
  });

  it('reports each failure precisely', () => {
    const ev = seal();
    expect(openFact({ ...ev, kind: 1 }, keyFor)).toEqual({ ok: false, reason: 'not-a-fact' });
    expect(openFact({ ...ev, tags: [['v', TIER]] }, keyFor)).toEqual({ ok: false, reason: 'bad-tags' });
    expect(openFact({ ...ev, content: 'AA==' }, keyFor)).toEqual({ ok: false, reason: 'bad-header' });
    expect(openFact(ev, () => null)).toEqual({ ok: false, reason: 'no-key' });
    // Another device's pubkey breaks the bound context: decrypt fails.
    expect(openFact({ ...ev, pubkey: newDeviceKey(insecureSeededRng('other')).pubkey }, keyFor)).toEqual({ ok: false, reason: 'decrypt-failed' });
  });

  it('parks a newer content version instead of dropping it', () => {
    const text = JSON.stringify({ v: 2, l: '5', type: 'entry', item: '56'.repeat(16), op: 'create', set: {} });
    const content = encryptFactContent(text, KEY, { kind: KIND_FACT, tierId: TIER, epochId: EPOCH, devicePubkey: DEVICE.pubkey }, insecureSeededRng('v2'));
    const ev = verifySignedEvent(signFactEvent({ key: DEVICE, tierId: TIER, counter: 4, content, createdAt: 1 }))!;
    expect(openFact(ev, keyFor)).toEqual({ ok: false, reason: 'newer-version', version: 2 });
  });

  it('reports unparseable plaintext', () => {
    const content = encryptFactContent('not json', KEY, { kind: KIND_FACT, tierId: TIER, epochId: EPOCH, devicePubkey: DEVICE.pubkey }, insecureSeededRng('junk'));
    const ev = verifySignedEvent(signFactEvent({ key: DEVICE, tierId: TIER, counter: 5, content, createdAt: 1 }))!;
    expect(openFact(ev, keyFor)).toEqual({ ok: false, reason: 'unparseable' });
  });

  it('refuses a key for the wrong epoch', () => {
    const ev = seal();
    expect(openFact(ev, (t) => (t === TIER ? tierKey(ROOT, epochId(2, ROOT), TIER) : null))).toEqual({ ok: false, reason: 'decrypt-failed' });
  });

  it('parks a newer cipher version instead of refusing it', () => {
    const ev = seal();
    const raw = fromBase64(ev.content);
    raw[0] = 2;
    expect(openFact({ ...ev, content: toBase64(raw) }, keyFor)).toEqual({ ok: false, reason: 'newer-version', version: 2 });
    raw[0] = 0;
    expect(openFact({ ...ev, content: toBase64(raw) }, keyFor)).toEqual({ ok: false, reason: 'bad-header' });
    expect(openFact({ ...ev, content: '' }, keyFor)).toEqual({ ok: false, reason: 'bad-header' });
  });

  it('freezes verified events at runtime', () => {
    const ev = seal();
    expect(Object.isFrozen(ev)).toBe(true);
    expect(Object.isFrozen(ev.tags)).toBe(true);
    expect(Object.isFrozen(ev.tags[0])).toBe(true);
    expect(() => {
      (ev as { content: string }).content = 'x';
    }).toThrow(TypeError);
    expect(() => {
      (ev.tags[0] as string[])[1] = 'x';
    }).toThrow(TypeError);
  });

  it('never throws on a bad key lookup', () => {
    const ev = seal();
    expect(openFact(ev, () => { throw new Error('boom'); })).toEqual({ ok: false, reason: 'no-key' });
    expect(openFact(ev, () => null)).toEqual({ ok: false, reason: 'no-key' });
    expect(openFact(ev, () => KEY.slice(0, 31))).toEqual({ ok: false, reason: 'no-key' });
    expect(openFact(ev, () => new Uint8Array(33))).toEqual({ ok: false, reason: 'no-key' });
  });

  it('refuses to seal content that would not parse back', () => {
    expect(() => seal({ ...CONTENT, l: '01' })).toThrow('seal: content would not parse');
  });

  it('binds the tier id into the cipher context', () => {
    const ev = seal();
    const other = 'ab'.repeat(16);
    const moved = { ...ev, tags: [['v', other], ev.tags[1]!] };
    expect(openFact(moved, () => KEY.slice())).toEqual({ ok: false, reason: 'decrypt-failed' });
  });
});

// spec 15 §3-§4 (closing clears memory): a tier-key copy a lookup hands out is zeroed as soon as it has been used.
describe('key copies are zeroed after use', () => {
  const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
  const capturing = () => {
    const got: Uint8Array[] = [];
    return { got, keyFor: (t: string, e: string) => { const k = keyFor(t, e); if (k) got.push(k); return k; } };
  };

  it('canRead zeroes the copy it looked at', () => {
    const c = capturing();
    expect(canRead(c.keyFor, TIER, EPOCH)).toBe(true);
    expect(c.got).toHaveLength(1);
    expect(isZero(c.got[0]!)).toBe(true);
    expect(canRead(() => KEY.slice(0, 31), TIER, EPOCH)).toBe(false);
  });

  it('openFact zeroes the copy after a successful open, a failed decrypt and a wrong-length key', () => {
    const ev = seal();
    const ok = capturing();
    expect(openFact(ev, ok.keyFor).ok).toBe(true);
    const bad = capturing();
    expect(openFact({ ...ev, pubkey: newDeviceKey(insecureSeededRng('other')).pubkey }, bad.keyFor)).toEqual({ ok: false, reason: 'decrypt-failed' });
    const short = KEY.slice(0, 31);
    expect(openFact(ev, () => short)).toEqual({ ok: false, reason: 'no-key' });
    for (const k of [...ok.got, ...bad.got, short]) expect(isZero(k)).toBe(true);
    expect(ok.got.length + bad.got.length).toBe(2);
  });
});
