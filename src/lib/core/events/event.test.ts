import { describe, expect, it } from 'vitest';
import { insecureSeededRng } from '../ports';
import { trustStored, type VerifyCache, verifySignedEvent } from './event';
import { newDeviceKey, signFactEvent } from './fact-event';

const key = newDeviceKey(insecureSeededRng('event-test'));
const raw = signFactEvent({ key, tierId: 'ab'.repeat(16), counter: 1, content: 'hello', createdAt: 5 });
const otherSig = signFactEvent({ key, tierId: 'ab'.repeat(16), counter: 2, content: 'other', createdAt: 5 }).sig;

describe('verifySignedEvent with a cache (spec 05 §4)', () => {
  it('adds `id:pubkey:sig` after a successful verify and not after a failure', () => {
    const cache: VerifyCache = new Set();
    expect(verifySignedEvent({ ...raw, sig: otherSig }, cache)).toBeNull();
    expect(cache.size).toBe(0);
    expect(verifySignedEvent(raw, cache)).not.toBeNull();
    expect([...cache]).toEqual([`${raw.id}:${raw.pubkey}:${raw.sig}`]);
  });

  it('a cache hit still recomputes the id: changed content fails', () => {
    const cache: VerifyCache = new Set([`${raw.id}:${raw.pubkey}:${raw.sig}`]);
    expect(verifySignedEvent(raw, cache)).not.toBeNull();
    expect(verifySignedEvent({ ...raw, content: 'tampered' }, cache)).toBeNull();
  });

  it('a changed sig misses the cache and fails the signature check', () => {
    const cache: VerifyCache = new Set([`${raw.id}:${raw.pubkey}:${raw.sig}`]);
    expect(verifySignedEvent({ ...raw, sig: otherSig }, cache)).toBeNull();
  });

  it('works without a cache as before', () => {
    expect(verifySignedEvent(raw)).not.toBeNull();
    expect(verifySignedEvent({ ...raw, content: 'tampered' })).toBeNull();
  });
});

describe('trustStored (spec 05 §4)', () => {
  it('accepts a good event and returns a frozen copy', () => {
    const ev = trustStored(raw);
    expect(ev).toEqual(raw);
    expect(Object.isFrozen(ev)).toBe(true);
    expect(ev).not.toBe(raw);
  });
  it('rejects a wrong id', () => {
    expect(trustStored({ ...raw, content: 'tampered' })).toBeNull();
    expect(trustStored({ ...raw, id: 'ab'.repeat(32) })).toBeNull();
  });
  it('rejects a bad shape', () => {
    expect(trustStored(null)).toBeNull();
    expect(trustStored('x')).toBeNull();
    expect(trustStored({ ...raw, tags: 'no' })).toBeNull();
    expect(trustStored({ ...raw, sig: 'zz' })).toBeNull();
  });
  it('accepts a bad signature, by design: the store was verified on entry', () => {
    expect(trustStored({ ...raw, sig: otherSig })).not.toBeNull();
    expect(verifySignedEvent({ ...raw, sig: otherSig })).toBeNull();
  });
});
