import { describe, expect, it } from 'vitest';
import { verifySignedEvent } from '../../src/lib/core/events/event';
import { newDeviceKey } from '../../src/lib/core/events/fact-event';
import { insecureSeededRng } from '../../src/lib/core/ports';
import { fakeClock, fakeSigner, SIGNER_TIMEOUT_MS, SignerRejected, SignerUnavailable } from './index';

const key = newDeviceKey(insecureSeededRng('fake-signer'));
const T = { kind: 4461, created_at: 1_700_000_000, tags: [], content: 'x' };

describe('fakeSigner', () => {
  it('signs with real signatures and logs requests', async () => {
    const s = fakeSigner({ key });
    const ev = await s.signEvent(T);
    expect(verifySignedEvent(ev)?.pubkey).toBe(key.pubkey);
    expect(s.requests).toEqual([{ method: 'sign_event', kind: 4461 }]);
  });
  it('rejects by policy and when unavailable', async () => {
    await expect(fakeSigner({ key, approve: () => false }).signEvent(T)).rejects.toBeInstanceOf(SignerRejected);
    await expect(fakeSigner({ key, available: () => false }).signEvent(T)).rejects.toBeInstanceOf(SignerUnavailable);
  });
  it('holds requests in manual mode until the test resolves them', async () => {
    const s = fakeSigner({ key, manual: true });
    const p = s.signEvent(T);
    expect(s.pending).toHaveLength(1);
    s.pending[0]!.resolve();
    expect((await p).pubkey).toBe(key.pubkey);
  });
  it('refuses NIP-44 on a dependant route and round-trips it on an owner route', async () => {
    const other = newDeviceKey(insecureSeededRng('peer'));
    await expect(fakeSigner({ key, dependant: true }).nip44.decrypt(other.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    const a = fakeSigner({ key });
    const b = fakeSigner({ key: other });
    expect(await b.nip44.decrypt(key.pubkey, await a.nip44.encrypt(other.pubkey, 'hello'))).toBe('hello');
  });

  it('keeps a manual request pending until resolved, and signs the template as it was asked', async () => {
    const s = fakeSigner({ key, manual: true });
    const t = { kind: 4461, created_at: 1_700_000_000, tags: [['a', 'b']], content: 'original' };
    let settled = false;
    const p = s.signEvent(t).finally(() => {
      settled = true;
    });
    t.content = 'changed';
    t.tags[0]![1] = 'changed';
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    s.pending[0]!.resolve();
    const ev = await p;
    expect(ev.content).toBe('original');
    expect(ev.tags).toEqual([['a', 'b']]);
  });
  it('rejects a manual request when the test rejects it', async () => {
    const s = fakeSigner({ key, manual: true });
    const p = s.signEvent(T);
    s.pending[0]!.reject(new SignerRejected());
    await expect(p).rejects.toBeInstanceOf(SignerRejected);
  });
  it('on a dependant route refuses NIP-44 encrypt but still signs', async () => {
    const other = newDeviceKey(insecureSeededRng('peer'));
    const s = fakeSigner({ key, dependant: true });
    await expect(s.nip44.encrypt(other.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    expect((await s.signEvent(T)).pubkey).toBe(key.pubkey);
  });
});

const MIN = 60_000;
const other = newDeviceKey(insecureSeededRng('peer'));
const PERMS = ['sign_event:4461', 'nip44_encrypt', 'nip44_decrypt'];

/** Let promise callbacks run without any real timer. */
/** The name of the error a promise rejects with. */
async function errName(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => 'resolved',
    (e: Error) => e.name,
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('fakeSigner on a fake clock (16 §1)', () => {
  it('answers after latencyMs of fake time, and not before', async () => {
    const clock = fakeClock();
    const s = fakeSigner({ key, clock, latencyMs: 2000 });
    let done = false;
    const p = s.signEvent(T).then((e) => {
      done = true;
      return e;
    });
    await clock.advance(1999);
    expect(done).toBe(false);
    await clock.advance(1);
    expect(done).toBe(true);
    expect((await p).pubkey).toBe(key.pubkey);
  });

  it('while asleep, hangs, logs the request, and answers on wake', async () => {
    const s = fakeSigner({ key });
    s.asleep();
    let done = false;
    const p = s.signEvent(T).then((e) => {
      done = true;
      return e;
    });
    await s.clock.advance(4 * MIN);
    expect(done).toBe(false);
    expect(s.requests).toEqual([{ method: 'sign_event', kind: 4461 }]);
    s.wake();
    await flush();
    expect(done).toBe(true);
    expect((await p).pubkey).toBe(key.pubkey);
  });

  it('while asleep, rejects with TimeoutError after 5 minutes of fake time, then wake does nothing', async () => {
    const s = fakeSigner({ key });
    s.asleep();
    const p = s.signEvent(T);
    const seen = errName(p);
    await s.clock.advance(SIGNER_TIMEOUT_MS - 1);
    let settled = false;
    void seen.then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    await s.clock.advance(1);
    expect(await seen).toBe('TimeoutError');
    s.wake();
    await flush();
    expect(s.requests).toHaveLength(1);
  });

  it('caps NIP-44 and a latency longer than 5 minutes the same way', async () => {
    const s = fakeSigner({ key, latencyMs: 10 * MIN });
    const p = errName(s.nip44.encrypt(other.pubkey, 'x'));
    await s.clock.advance(5 * MIN);
    expect(await p).toBe('TimeoutError');
  });

  it('a manual request times out too, and leaves pending', async () => {
    const s = fakeSigner({ key, manual: true });
    const p = errName(s.signEvent(T));
    await flush();
    expect(s.pending).toHaveLength(1);
    await s.clock.advance(5 * MIN);
    expect(await p).toBe('TimeoutError');
    expect(s.pending).toHaveLength(0);
  });

  it('uses no real timers: a never-advanced clock leaves a sleeping request pending forever', async () => {
    const s = fakeSigner({ key });
    s.asleep();
    let settled = false;
    void s.signEvent(T).then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
  });
});

describe('fakeSigner Allow always', () => {
  it('rejects NIP-44 with SignerRejected when off, still signs, and is switchable', async () => {
    const s = fakeSigner({ key, allowAlways: false });
    await expect(s.nip44.encrypt(other.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    await expect(s.nip44.decrypt(other.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    expect((await s.signEvent(T)).pubkey).toBe(key.pubkey);
    s.setAllowAlways(true);
    const ct = await s.nip44.encrypt(other.pubkey, 'hi');
    expect(await s.nip44.decrypt(other.pubkey, ct)).toBe('hi');
    expect(s.requests.map((r) => r.method)).toEqual(['nip44_encrypt', 'nip44_decrypt', 'sign_event', 'nip44_encrypt', 'nip44_decrypt']);
  });
});

describe('fakeSigner pairing', () => {
  const client = newDeviceKey(insecureSeededRng('client')).pubkey;

  it('returns an IdentitySigner for the person, and logs the pairing, the perms and later requests', async () => {
    const s = fakeSigner({ key });
    const paired = await s.pair({ clientPubkey: client, perms: PERMS });
    expect(paired.pubkey).toBe(key.pubkey);
    expect(s.pairings).toEqual([{ clientPubkey: client, perms: PERMS }]);
    expect(verifySignedEvent(await paired.signEvent(T))?.pubkey).toBe(key.pubkey);
    const ct = await paired.nip44.encrypt(key.pubkey, 'self');
    expect(await paired.nip44.decrypt(key.pubkey, ct)).toBe('self');
    expect(s.requests).toEqual([
      { method: 'connect' },
      { method: 'sign_event', kind: 4461, client },
      { method: 'nip44_encrypt', client },
      { method: 'nip44_decrypt', client },
    ]);
    expect(s.count('sign_event')).toBe(1);
    expect(s.count('sign_event', 4460)).toBe(0);
    expect(s.count()).toBe(4);
  });

  it('refuses what the pairing did not grant', async () => {
    const s = fakeSigner({ key });
    const paired = await s.pair({ clientPubkey: client, perms: ['sign_event:4461'] });
    await expect(paired.signEvent({ ...T, kind: 4460 })).rejects.toBeInstanceOf(SignerRejected);
    await expect(paired.nip44.encrypt(key.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    expect((await paired.signEvent(T)).kind).toBe(4461);
  });

  it('honours Allow always, asleep and unavailability for a paired signer', async () => {
    const s = fakeSigner({ key, allowAlways: false });
    const paired = await s.pair({ clientPubkey: client, perms: PERMS });
    await expect(paired.nip44.encrypt(key.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    s.asleep();
    const p = errName(paired.signEvent(T));
    await s.clock.advance(SIGNER_TIMEOUT_MS);
    expect(await p).toBe('TimeoutError');
    s.wake();
    const down = fakeSigner({ key, available: () => false });
    await expect(down.pair({ clientPubkey: client, perms: PERMS })).rejects.toBeInstanceOf(SignerUnavailable);
    expect(down.pairings).toEqual([]);
  });

  it('pairing times out while asleep and aborts on an aborted signal', async () => {
    const s = fakeSigner({ key });
    s.asleep();
    const p = errName(s.pair({ clientPubkey: client, perms: PERMS }));
    await s.clock.advance(5 * MIN);
    expect(await p).toBe('TimeoutError');
    const ctl = new AbortController();
    ctl.abort();
    expect(await errName(fakeSigner({ key }).pair({ clientPubkey: client, perms: PERMS, signal: ctl.signal }))).toBe('AbortError');
  });
});

describe('fakeSigner pairing abort (14 section 3)', () => {
  const client = newDeviceKey(insecureSeededRng('client')).pubkey;

  it('an already-aborted pair() is logged as connect and rejects with AbortError', async () => {
    const s = fakeSigner({ key });
    const ctl = new AbortController();
    ctl.abort();
    expect(await errName(s.pair({ clientPubkey: client, perms: PERMS, signal: ctl.signal }))).toBe('AbortError');
    expect(s.requests).toEqual([{ method: 'connect' }]);
    expect(s.pairings).toEqual([]);
  });

  it('an abort while asleep rejects at once, and a later wake does not pair', async () => {
    const s = fakeSigner({ key });
    s.asleep();
    const ctl = new AbortController();
    const p = errName(s.pair({ clientPubkey: client, perms: PERMS, signal: ctl.signal }));
    await flush();
    ctl.abort();
    expect(await p).toBe('AbortError');
    s.wake();
    await s.clock.advance(5 * MIN);
    expect(s.pairings).toEqual([]);
  });

  it('an abort during latency rejects at once, and the delayed answer never lands', async () => {
    const s = fakeSigner({ key, latencyMs: 2000 });
    const ctl = new AbortController();
    const p = errName(s.pair({ clientPubkey: client, perms: PERMS, signal: ctl.signal }));
    await s.clock.advance(1000);
    ctl.abort();
    expect(await p).toBe('AbortError');
    await s.clock.advance(5 * MIN);
    expect(s.pairings).toEqual([]);
  });
});

describe('fakeSigner dependant route for a child persona (01 §5)', () => {
  it('signs, refuses NIP-44 through a paired signer, and reuses one client key within the paired-app limit', async () => {
    const s = fakeSigner({ key, dependant: true, maxPairedApps: 1 });
    const stable = newDeviceKey(insecureSeededRng('stable')).pubkey;
    const a = await s.pair({ clientPubkey: stable, perms: PERMS });
    expect((await a.signEvent(T)).pubkey).toBe(key.pubkey);
    await expect(a.nip44.encrypt(key.pubkey, 'x')).rejects.toBeInstanceOf(SignerRejected);
    await s.pair({ clientPubkey: stable, perms: PERMS });
    await expect(s.pair({ clientPubkey: newDeviceKey(insecureSeededRng('second')).pubkey, perms: PERMS })).rejects.toBeInstanceOf(SignerRejected);
    expect(s.pairings).toHaveLength(2);
  });
});

describe('fakeSigner errors use exactly the four 14 section 3 names', () => {
  it('names them', async () => {
    const names = new Set<string>();
    const grab = (p: Promise<unknown>) => p.catch((e: Error) => names.add(e.name));
    await grab(fakeSigner({ key, approve: () => false }).signEvent(T));
    await grab(fakeSigner({ key, available: () => false }).signEvent(T));
    const s = fakeSigner({ key });
    s.asleep();
    const t = grab(s.signEvent(T));
    await s.clock.advance(5 * MIN);
    await t;
    const ctl = new AbortController();
    ctl.abort();
    await grab(fakeSigner({ key }).pair({ clientPubkey: key.pubkey, perms: [], signal: ctl.signal }));
    expect([...names].sort()).toEqual(['AbortError', 'SignerRejected', 'SignerUnavailable', 'TimeoutError']);
  });
});
