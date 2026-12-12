import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { insecureSeededRng, type Rng } from '../ports';
import { pickEvent, verifySignedEvent } from './event';
import { clampCreatedAt, KIND_FACT, newDeviceKey, readFactTags, signFactEvent } from './fact-event';

const TIER = 'ab'.repeat(16);

function sample() {
  const key = newDeviceKey(insecureSeededRng('device-1'));
  const ev = signFactEvent({ key, tierId: TIER, counter: 7, content: 'Y29udGVudA==', createdAt: 1_700_000_000 });
  return { key, ev };
}

describe('device keys', () => {
  it('throws if the rng returns the wrong length', () => {
    const short: Rng = { bytes: () => new Uint8Array(31) };
    expect(() => newDeviceKey(short)).toThrow('device key: rng failed to produce a valid key');
  });
  it('gives up after bounded attempts on invalid scalars', () => {
    let calls = 0;
    const zeros: Rng = { bytes: (n) => (calls++, new Uint8Array(n)) };
    expect(() => newDeviceKey(zeros)).toThrow('device key: rng failed to produce a valid key');
    expect(calls).toBe(8);
  });

  it('derive a 64-hex pubkey deterministically from the rng', () => {
    expect(newDeviceKey(insecureSeededRng('k')).pubkey).toBe(newDeviceKey(insecureSeededRng('k')).pubkey);
    expect(newDeviceKey(insecureSeededRng('k')).pubkey).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('fact events', () => {
  it('sign kind 4460 with exactly v and c tags', () => {
    const { key, ev } = sample();
    expect(ev.kind).toBe(KIND_FACT);
    expect(ev.pubkey).toBe(key.pubkey);
    expect(ev.tags).toEqual([['v', TIER], ['c', '7']]);
    expect(verifySignedEvent(JSON.parse(JSON.stringify(ev)))).not.toBeNull();
    expect(readFactTags(ev)).toEqual({ tierId: TIER, counter: 7 });
  });

  it('rejects a spread copy with altered content even when the original carries a cached verify', () => {
    const key = newDeviceKey(insecureSeededRng('device-1'));
    const signed = finalizeEvent(
      { kind: KIND_FACT, tags: [['v', TIER], ['c', '1']], content: 'Y29udGVudA==', created_at: 1_700_000_000 },
      key.secretKey,
    );
    expect(verifyEvent(signed)).toBe(true); // caches `true` on the hidden symbol, which a spread copies
    expect(verifySignedEvent({ ...signed, content: 'ZXZpbA==' })).toBeNull();
  });

  it('rejects extra, missing or malformed tags', () => {
    const { ev } = sample();
    expect(readFactTags({ ...ev, tags: [['v', TIER]] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [['v', TIER], ['c', '7'], ['x', '1']] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [['v', TIER.toUpperCase()], ['c', '7']] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [['v', TIER], ['c', '07']] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [['v', TIER], ['c', '0']] })).toBeNull();
  });

  it('rejects reversed order, a 3-element tag, a non-numeric counter and no tags', () => {
    const { ev } = sample();
    expect(readFactTags({ ...ev, tags: [['c', '7'], ['v', TIER]] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [['v', TIER, 'x'], ['c', '7']] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [['v', TIER], ['c', 'abc']] })).toBeNull();
    expect(readFactTags({ ...ev, tags: [] })).toBeNull();
  });

  it('accepts a counter up to the max safe integer and rejects beyond', () => {
    const { ev } = sample();
    expect(readFactTags({ ...ev, tags: [['v', TIER], ['c', '9007199254740991']] })).toEqual({
      tierId: TIER,
      counter: 9007199254740991,
    });
    expect(readFactTags({ ...ev, tags: [['v', TIER], ['c', '9007199254740993']] })).toBeNull();
  });

  it('pickEvent refuses non-events', () => {
    expect(pickEvent(null)).toBeNull();
    expect(pickEvent({ kind: 1 })).toBeNull();
  });

  it('pickEvent refuses a sparse tag array or a sparse tag', () => {
    const { ev } = sample();
    // eslint-disable-next-line no-sparse-arrays
    expect(pickEvent({ ...ev, tags: [['v', TIER], , ['c', '7']] })).toBeNull();
    const sparseTag: string[] = new Array(2);
    sparseTag[0] = 'v';
    expect(pickEvent({ ...ev, tags: [sparseTag] })).toBeNull();
    expect(pickEvent(ev)).not.toBeNull();
  });

  it('rejects a non-integer created_at', () => {
    const key = newDeviceKey(insecureSeededRng('d'));
    expect(() => signFactEvent({ key, tierId: TIER, counter: 1, content: 'AA==', createdAt: 1.5 })).toThrow(
      'fact event: bad created_at',
    );
  });

  it('rejects a counter below 1', () => {
    const key = newDeviceKey(insecureSeededRng('d'));
    expect(() => signFactEvent({ key, tierId: TIER, counter: 0, content: 'AA==', createdAt: 1 })).toThrow();
  });
});

describe('clampCreatedAt', () => {
  it('keeps the device time when no relay time is known', () => {
    expect(clampCreatedAt(2_000, null)).toBe(2_000);
  });
  it('clamps a fast clock to 300 s after the latest relay time', () => {
    expect(clampCreatedAt(9_999_999, 1_000)).toBe(1_300);
    expect(clampCreatedAt(1_100, 1_000)).toBe(1_100);
  });
});
