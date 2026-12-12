import { getEventHash } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { signDeterministic } from '../../../../test/deterministic-sign';
import { fakeSigner, SignerUnavailable } from '../../../../test/fake-signer';
import { newDeviceKey } from '../events/fact-event';
import { type Clock, type EventTemplate, type IdentitySigner, inProcessLocks, insecureSeededRng, type KV, memoryKV } from '../ports';
import { createSignQueue } from './sign-queue';

const key = newDeviceKey(insecureSeededRng('queue-identity'));
const T = { kind: 4461, created_at: 1_700_000_000, tags: [['n', '1']], content: '{"v":1}' };
const expectedId = getEventHash({ ...T, pubkey: key.pubkey });

function clockAt(start: number): Clock & { advance(s: number): void } {
  let t = start;
  return { nowSeconds: () => t, advance: (s) => { t += s; } };
}

describe('sign queue', () => {
  it('keeps the first template for an id and signs it', async () => {
    const kv = memoryKV();
    const q = createSignQueue({ kv, signer: fakeSigner({ key }), clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm today', T);
    await q.enqueue('b1', 'Confirm today', { ...T, content: 'other' });
    expect(JSON.parse((await kv.get(`signq:${key.pubkey}:b1`))!).template).toEqual(T);
    await q.drain();
    const item = (await q.get('b1'))!;
    expect(item.state).toBe('signed');
    expect(item.signed!.id).toBe(expectedId);
  });

  it('treats a corrupt row as absent: list and drain still serve the other items (M6)', async () => {
    const kv = memoryKV();
    const q = createSignQueue({ kv, signer: fakeSigner({ key }), clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    await kv.put(`signq:${key.pubkey}:bad`, '{not json');
    await kv.put(`signq:${key.pubkey}:num`, '42');
    await kv.put(`signq:${key.pubkey}:other`, JSON.stringify({ id: 'someone-else', template: T, state: 'waiting' }));
    expect((await q.list()).map((i) => i.id)).toEqual(['b1']);
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('signed');
    expect(await q.get('bad')).toBeNull();
  });

  it('inside the window only a person\'s tap on the signer sends it again (NIP-55, 01 §2)', async () => {
    let tapped = false;
    const real = fakeSigner({ key, available: () => tapped });
    const signer: IdentitySigner = { pubkey: real.pubkey, signEvent: (t) => real.signEvent(t), nip44: real.nip44, screenAllowed: () => tapped };
    const clock = clockAt(0);
    const q = createSignQueue({ kv: memoryKV(), signer, clock });
    await q.enqueue('b1', 'Confirm', T);
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('requested');
    expect(real.requests).toHaveLength(1);
    await q.drain();
    expect(real.requests).toHaveLength(1);
    tapped = true;
    await q.drain();
    expect(real.requests).toHaveLength(2);
    expect((await q.get('b1'))!.signed!.id).toBe(expectedId);
  });

  it('a tap does not bring back a refusal: that has its own retry (03 §3)', async () => {
    const real = fakeSigner({ key, approve: () => false });
    const signer: IdentitySigner = { pubkey: real.pubkey, signEvent: (t) => real.signEvent(t), nip44: real.nip44, screenAllowed: () => true };
    const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    await q.drain();
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('rejected');
    expect(real.requests).toHaveLength(1);
  });

  it('does not re-prompt within the window, then resends the identical template', async () => {
    let up = false;
    const signer = fakeSigner({ key, available: () => up });
    const clock = clockAt(0);
    const q = createSignQueue({ kv: memoryKV(), signer, clock });
    await q.enqueue('b1', 'Confirm', T);
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('requested');
    await q.drain();
    expect(signer.requests).toHaveLength(1);
    clock.advance(301);
    up = true;
    await q.drain();
    expect(signer.requests).toHaveLength(2);
    expect((await q.get('b1'))!.signed!.id).toBe(expectedId);
  });

  it('accepts a late answer to a request that is still on the signer screen', async () => {
    const signer = fakeSigner({ key, manual: true });
    const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    const draining = q.drain();
    while (signer.pending.length === 0) await new Promise((r) => setTimeout(r, 1));
    expect(signer.pending).toHaveLength(1);
    signer.pending[0]!.resolve();
    await draining;
    expect((await q.get('b1'))!.signed!.id).toBe(expectedId);
  });

  it('treats a refusal as final until retried', async () => {
    let approve = false;
    const signer = fakeSigner({ key, approve: () => approve });
    const clock = clockAt(0);
    const q = createSignQueue({ kv: memoryKV(), signer, clock });
    await q.enqueue('b1', 'Confirm', T);
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('rejected');
    clock.advance(10_000);
    await q.drain();
    expect(signer.requests).toHaveLength(1);
    approve = true;
    await q.retry('b1');
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('signed');
  });

  it('rejects an answer that does not match the template', async () => {
    const other = newDeviceKey(insecureSeededRng('queue-other'));
    const q = createSignQueue({ kv: memoryKV(), signer: { ...fakeSigner({ key: other }), pubkey: key.pubkey }, clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('rejected');
  });

  it('a transport error is not a refusal', async () => {
    const signer = fakeSigner({ key });
    const q = createSignQueue({
      kv: memoryKV(),
      signer: { ...signer, signEvent: async () => { throw new SignerUnavailable(); } },
      clock: clockAt(0),
    });
    await q.enqueue('b1', 'Confirm', T);
    await q.drain();
    expect((await q.get('b1'))!.state).toBe('requested');
  });

  describe('answers that do not match the template are rejected', () => {
    function answering(make: () => unknown): IdentitySigner {
      return { ...fakeSigner({ key }), signEvent: async () => make() as never };
    }
    const cases: [string, () => unknown][] = [
      ['kind', () => signDeterministic({ ...T, kind: 4462 }, key.secretKey)],
      ['created_at', () => signDeterministic({ ...T, created_at: T.created_at + 1 }, key.secretKey)],
      ['tags', () => signDeterministic({ ...T, tags: [['n', '2']] }, key.secretKey)],
      ['content', () => signDeterministic({ ...T, content: '{"v":2}' }, key.secretKey)],
      ['signature', () => {
        const good = signDeterministic(T, key.secretKey);
        return { ...good, sig: (good.sig[0] === '0' ? '1' : '0') + good.sig.slice(1) };
      }],
      ['null', () => null],
      ['a non-object', () => 'signed'],
    ];
    for (const [name, make] of cases) {
      it(name, async () => {
        const q = createSignQueue({ kv: memoryKV(), signer: answering(make), clock: clockAt(0) });
        await q.enqueue('b1', 'Confirm', T);
        await q.drain();
        const item = (await q.get('b1'))!;
        expect(item.state).toBe('rejected');
        expect(item.signed).toBeNull();
      });
    }
  });

  it('a second queue over the same store sees the item and does not resend within the window', async () => {
    const kv = memoryKV();
    const signer = fakeSigner({ key, available: () => false });
    const clock = clockAt(0);
    const a = createSignQueue({ kv, signer, clock });
    await a.enqueue('b1', 'Confirm', T);
    await a.drain();
    const b = createSignQueue({ kv, signer, clock });
    expect((await b.get('b1'))!.state).toBe('requested');
    expect(await b.list()).toHaveLength(1);
    await b.drain();
    expect(signer.requests).toHaveLength(1);
  });

  it('retries a stored refusal after a reload', async () => {
    const kv = memoryKV();
    const clock = clockAt(0);
    const a = createSignQueue({ kv, signer: fakeSigner({ key, approve: () => false }), clock });
    await a.enqueue('b1', 'Confirm', T);
    await a.drain();
    expect((await a.get('b1'))!.state).toBe('rejected');
    const b = createSignQueue({ kv, signer: fakeSigner({ key }), clock });
    await b.drain();
    expect((await b.get('b1'))!.state).toBe('rejected');
    await b.retry('b1');
    await b.drain();
    const item = (await b.get('b1'))!;
    expect(item.state).toBe('signed');
    expect(item.signed!.id).toBe(expectedId);
  });

  it('accepts a late answer after the window and does not prompt again while it is in flight', async () => {
    const signer = fakeSigner({ key, manual: true });
    const clock = clockAt(0);
    const q = createSignQueue({ kv: memoryKV(), signer, clock });
    await q.enqueue('b1', 'Confirm', T);
    const first = q.drain();
    while (signer.pending.length === 0) await new Promise((r) => setTimeout(r, 1));
    clock.advance(301);
    await q.drain();
    expect(signer.requests).toHaveLength(1);
    signer.pending[0]!.resolve();
    await first;
    expect((await q.get('b1'))!.state).toBe('signed');
  });

  it('overlapping drains send one request and end signed', async () => {
    const signer = fakeSigner({ key });
    const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    await Promise.all([q.drain(), q.drain()]);
    expect(signer.requests).toHaveLength(1);
    expect((await q.get('b1'))!.state).toBe('signed');
  });

  it('a signer that never answers does not block other items', async () => {
    const signer = fakeSigner({ key, manual: true });
    const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    void q.drain();
    while (signer.pending.length === 0) await new Promise((r) => setTimeout(r, 1));
    const t2: EventTemplate = { ...T, tags: [['n', '2']] };
    await q.enqueue('b2', 'Confirm 2', t2);
    expect((await q.get('b2'))!.state).toBe('waiting');
  });

  it('a late refusal never downgrades a signed item', async () => {
    const signer = fakeSigner({ key, manual: true });
    const kv = memoryKV();
    const q = createSignQueue({ kv, signer, clock: clockAt(0) });
    await q.enqueue('b1', 'Confirm', T);
    const draining = q.drain();
    while (signer.pending.length === 0) await new Promise((r) => setTimeout(r, 1));
    // Another process (same store) already stored the signed result.
    const stored = JSON.parse((await kv.get(`signq:${key.pubkey}:b1`))!);
    await kv.put(`signq:${key.pubkey}:b1`, JSON.stringify({ ...stored, state: 'signed', signed: signDeterministic(T, key.secretKey) }));
    signer.pending[0]!.reject(Object.assign(new Error('no'), { name: 'SignerRejected' }));
    await draining;
    expect((await q.get('b1'))!.state).toBe('signed');
  });

  describe('a KV failure never leaks an in-flight id', () => {
    function flakyKV(): { kv: KV; failKey: { value: string | null } } {
      const inner = memoryKV();
      const failKey: { value: string | null } = { value: null };
      return {
        failKey,
        kv: {
          ...inner,
          async put(k, v) {
            if (k === failKey.value) throw new Error('disk full');
            return inner.put(k, v);
          },
        },
      };
    }

    it('a failed claim save leaves the item as it was and a later drain sends it', async () => {
      const { kv, failKey } = flakyKV();
      const signer = fakeSigner({ key });
      const q = createSignQueue({ kv, signer, clock: clockAt(0) });
      await q.enqueue('b1', 'Confirm', T);
      failKey.value = `signq:${key.pubkey}:b1`;
      await expect(q.drain()).rejects.toThrow('disk full');
      expect(signer.requests).toHaveLength(0);
      expect((await q.get('b1'))!.state).toBe('waiting');
      failKey.value = null;
      await q.drain();
      expect(signer.requests).toHaveLength(1);
      expect((await q.get('b1'))!.state).toBe('signed');
    });

    it('one failed claim does not strand the other items in the same drain', async () => {
      const { kv, failKey } = flakyKV();
      const signer = fakeSigner({ key });
      const q = createSignQueue({ kv, signer, clock: clockAt(0) });
      await q.enqueue('b1', 'Confirm', T);
      await q.enqueue('b2', 'Confirm 2', { ...T, tags: [['n', '2']] });
      failKey.value = `signq:${key.pubkey}:b1`;
      await expect(q.drain()).rejects.toThrow('disk full');
      expect((await q.get('b2'))!.state).toBe('signed');
      expect((await q.get('b1'))!.state).toBe('waiting');
      failKey.value = null;
      await q.drain();
      expect((await q.get('b1'))!.state).toBe('signed');
      expect(signer.requests).toHaveLength(2);
    });
  });

  it('two queues sharing one Locks never request the same item twice at once (M1c Task 9)', async () => {
    const kv = memoryKV();
    const locks = inProcessLocks();
    const signer = fakeSigner({ key, manual: true });
    const q1 = createSignQueue({ kv, signer, clock: clockAt(0), locks, device: 'dev' });
    const q2 = createSignQueue({ kv, signer, clock: clockAt(0), locks, device: 'dev' });
    await q1.enqueue('b1', 'Confirm', T);
    const d1 = q1.drain();
    const d2 = q2.drain();
    while (signer.pending.length === 0) await new Promise((r) => setTimeout(r, 1));
    // Give the second drain every chance to ask too.
    await new Promise((r) => setTimeout(r, 20));
    expect(signer.requests).toHaveLength(1);
    signer.pending[0]!.resolve();
    await Promise.all([d1, d2]);
    expect(signer.requests).toHaveLength(1);
    expect((await q2.get('b1'))!.state).toBe('signed');
  });

  it('without locks a second queue over the same KV can double-request (the race the locks close)', async () => {
    const kv = memoryKV();
    const signer = fakeSigner({ key, manual: true });
    const q1 = createSignQueue({ kv, signer, clock: clockAt(0) });
    const q2 = createSignQueue({ kv, signer, clock: clockAt(0) });
    await q1.enqueue('b1', 'Confirm', T);
    const draining = Promise.all([q1.drain(), q2.drain()]);
    await new Promise((r) => setTimeout(r, 20));
    expect(signer.requests.length).toBeGreaterThan(1);
    for (const p of signer.pending) p.resolve();
    await draining;
  });

  it('queues of different signers over one KV never drain or overwrite each other\'s items (M1c final review L1)', async () => {
    const kv = memoryKV();
    const other = newDeviceKey(insecureSeededRng('queue-other-identity'));
    const a = fakeSigner({ key });
    const b = fakeSigner({ key: other });
    const qa = createSignQueue({ kv, signer: a, clock: clockAt(0) });
    const qb = createSignQueue({ kv, signer: b, clock: clockAt(0) });
    await qa.enqueue('same', 'Confirm', T);
    await qb.enqueue('same', 'Confirm', { ...T, content: 'b' });
    await qb.drain();
    // b answered only its own item; a's is untouched and still waits for a.
    expect(b.requests).toHaveLength(1);
    expect((await qa.get('same'))!.state).toBe('waiting');
    expect((await qb.get('same'))!.signed!.pubkey).toBe(other.pubkey);
    expect((await qa.list()).map((i) => i.template.content)).toEqual([T.content]);
    await qa.drain();
    expect((await qa.get('same'))!.signed!.id).toBe(expectedId);
    await qb.forget('same');
    expect(await qb.get('same')).toBeNull();
    expect((await qa.get('same'))!.state).toBe('signed');
  });

  it('once writable() is false nothing is written, and a drain in flight leaves the item as stored (M1c final review L5)', async () => {
    const kv = memoryKV();
    let open = true;
    const signer = fakeSigner({ key, manual: true });
    const q = createSignQueue({ kv, signer, clock: clockAt(0), writable: () => open });
    await q.enqueue('b1', 'Confirm', T);
    const draining = q.drain();
    while (signer.pending.length === 0) await new Promise((r) => setTimeout(r, 1));
    const before = await kv.get(`signq:${key.pubkey}:b1`);
    open = false;
    signer.pending[0]!.resolve();
    await draining;
    expect(await kv.get(`signq:${key.pubkey}:b1`)).toBe(before);
    expect((await q.get('b1'))!.state).toBe('requested');
    await q.enqueue('b2', 'Confirm 2', T);
    await q.forget('b1');
    expect(await kv.keys('signq:')).toEqual([`signq:${key.pubkey}:b1`]);
  });
  // Batch 25 (ruling B2, B4, C2, C3): a signer may say a requested item is due again inside its window (`mayAskAgain`): a fresh screen answer, or a kept late answer for exactly this template.
  describe('a signer that says "ask again" (batch 25)', () => {
    function asking(over: Partial<IdentitySigner> = {}) {
      const real = fakeSigner({ key, available: () => false });
      const signer: IdentitySigner = { pubkey: real.pubkey, signEvent: (t) => real.signEvent(t), nip44: real.nip44, ...over };
      return { real, signer };
    }

    it('a requested item inside its window is sent again, and keeps its requestedAt (C3); the window end stays where it was', async () => {
      let again = false;
      const { real, signer } = asking({ mayAskAgain: () => again });
      const clock = clockAt(1000);
      const kv = memoryKV();
      const q = createSignQueue({ kv, signer, clock });
      await q.enqueue('b1', 'Confirm', T);
      await q.drain();
      expect((await q.get('b1'))!).toMatchObject({ state: 'requested', requestedAt: 1000, attempts: 1 });
      clock.advance(100);
      await q.drain();
      expect(real.requests).toHaveLength(1); // not due: the signer does not say so
      again = true;
      await q.drain();
      expect(real.requests).toHaveLength(2);
      expect((await q.get('b1'))!).toMatchObject({ state: 'requested', requestedAt: 1000, attempts: 2 });
      again = false;
      clock.advance(199);
      await q.drain();
      expect(real.requests).toHaveLength(2); // 299 s after the first request: still inside the window
      clock.advance(1);
      await q.drain();
      expect(real.requests).toHaveLength(3); // the window ends where it would have without the second ask
      expect((await q.get('b1'))!.requestedAt).toBe(1300);
    });

    it('a person\'s tap or a window end still stamps a new requestedAt: only a signer\'s say-so keeps it', async () => {
      let tapped = false;
      const { signer } = asking({ screenAllowed: () => tapped, mayAskAgain: () => true });
      const clock = clockAt(0);
      const q = createSignQueue({ kv: memoryKV(), signer, clock });
      await q.enqueue('b1', 'Confirm', T);
      await q.drain();
      clock.advance(50);
      tapped = true; // due by the tap as well: that is a new request
      await q.drain();
      expect((await q.get('b1'))!).toMatchObject({ requestedAt: 50, attempts: 2 });
    });

    it('never for a refusal (that has its own retry) nor for an item that was never asked or is signed', async () => {
      const real = fakeSigner({ key, approve: () => false });
      const signer: IdentitySigner = { pubkey: real.pubkey, signEvent: (t) => real.signEvent(t), nip44: real.nip44, mayAskAgain: () => true };
      const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
      await q.enqueue('b1', 'Confirm', T);
      await q.drain();
      await q.drain();
      expect((await q.get('b1'))!.state).toBe('rejected');
      expect(real.requests).toHaveLength(1);
      const open = fakeSigner({ key });
      const q2 = createSignQueue({ kv: memoryKV(), signer: { pubkey: open.pubkey, signEvent: (t) => open.signEvent(t), nip44: open.nip44, mayAskAgain: () => true }, clock: clockAt(0) });
      await q2.enqueue('b1', 'Confirm', T);
      await q2.drain();
      await q2.drain();
      expect(open.requests).toHaveLength(1); // signed at once: a signed item is not asked again
    });

    it('T7 (queue half): it asks the signer about the item\'s own template, so a say-so about another template makes nothing due', async () => {
      const other = { ...T, content: 'other' };
      const asked: string[] = [];
      const { real, signer } = asking({ mayAskAgain: (t) => { asked.push(t.content); return t.content === 'other'; } });
      const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
      await q.enqueue('b1', 'Confirm', T);
      await q.enqueue('b2', 'Confirm', other);
      await q.drain();
      expect(real.requests).toHaveLength(2);
      await q.drain();
      expect(real.requests).toHaveLength(3); // only b2 came due again
      expect(new Set(asked)).toEqual(new Set([T.content, 'other']));
    });

    it('T6: a signer with no such method behaves as before: inside the window nothing is sent again', async () => {
      const { real, signer } = asking();
      const q = createSignQueue({ kv: memoryKV(), signer, clock: clockAt(0) });
      await q.enqueue('b1', 'Confirm', T);
      await q.drain();
      await q.drain();
      await q.drain();
      expect(real.requests).toHaveLength(1);
      expect((await q.get('b1'))!).toMatchObject({ requestedAt: 0, attempts: 1 });
    });
  });
});
