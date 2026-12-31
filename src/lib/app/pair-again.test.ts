import { describe, expect, it } from 'vitest';
import { clientKeyFromSecret, fromHex, toHex, utf8 } from '../core';
import { insecureSeededRng } from '../core/ports';
import { npubShort } from '../views';
import { SESSION_KEY_NAME, SIGNER_KEY_NAME } from './key-names';
import { type PairAgainContext, type PairAgainPorts, runPairAgain, stagedSlots } from './pair-again';
import type { SessionSigner } from './runtime-ports';

const PERSON = 'cd'.repeat(32);
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.example';
const OTHER_SECRET = new Uint8Array(32).fill(9);
const otherValue = (): Uint8Array => utf8(toHex(OTHER_SECRET));

function harness() {
  const slots = new Map<string, Uint8Array>();
  const ks: PairAgainContext['ks'] = {
    get: async (name) => slots.get(name)?.slice() ?? null,
    put: async (name, value) => { slots.set(name, value.slice()); },
    delete: async (name) => { slots.delete(name); },
  };
  let open = true, attached = 0, logouts = 0, closes = 0;
  const signer = { pubkey: PERSON, close: () => { closes++; }, logout: async () => { logouts++; } } as unknown as SessionSigner;
  const ctx: PairAgainContext = { ks, rng: insecureSeededRng('pair-again'), person: PERSON, stillOpen: () => open, attach: () => { attached++; } };
  return { slots, ks, ctx, signer, close() { open = false; }, get attached() { return attached; }, get logouts() { return logouts; }, get closes() { return closes; } };
}
const sameKey = (slots: Map<string, Uint8Array>): boolean => { const held = slots.get(SESSION_KEY_NAME); return held !== undefined && held.every((byte, i) => byte === otherValue()[i]); };

// Whatever keeps attempts to one at a time, an attempt only ever deletes or completes its own key (spec 01 §2): these put another key in the slot under it.
describe('an attempt whose key is no longer the stored one', () => {
  it('does not delete the other key when pairing fails', async () => {
    const h = harness();
    const r = await runPairAgain(h.ctx, { pair: async () => { h.slots.set(SESSION_KEY_NAME, otherValue()); throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }, checkAllowAlways: async () => undefined });
    expect(r).toEqual({ ok: false, reason: 'pairing-failed', error: 'TimeoutError' });
    expect(sameKey(h.slots)).toBe(true);
  });
  it('does not delete the other key when it is given up', async () => {
    const h = harness();
    const r = await runPairAgain(h.ctx, { pair: async () => ({ signer: h.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => { h.slots.set(SESSION_KEY_NAME, otherValue()); throw Object.assign(new Error('x'), { name: 'SignerRejected' }); } });
    if (r.ok || !('retry' in r)) throw new Error('expected stuck');
    await r.cancel();
    expect(h.logouts).toBe(1);
    expect(h.closes).toBe(1);
    expect(sameKey(h.slots)).toBe(true);
  });
  it('refuses to write its link: signer present means session is the key it was paired with', async () => {
    const h = harness();
    let client = '';
    const r = await runPairAgain(h.ctx, { pair: async (key) => { client = key.pubkey; return { signer: h.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => { h.slots.set(SESSION_KEY_NAME, otherValue()); } });
    expect(r).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect: { clientPubkey: client, shortNpub: npubShort(client) } });
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(false);
    expect(h.attached).toBe(0);
    expect(h.closes).toBe(1);
    expect(sameKey(h.slots)).toBe(true);
    expect(clientKeyFromSecret(OTHER_SECRET).pubkey).not.toBe(client);
  });
});

describe('how an attempt ends', () => {
  const stuckPorts = (signer: SessionSigner): PairAgainPorts => ({ pair: async () => ({ signer, bunkerUri: BUNKER }), checkAllowAlways: async () => { throw Object.assign(new Error('x'), { name: 'SignerRejected' }); } });
  it('a closing session returns the connection it had made', async () => {
    const h = harness();
    let client = '';
    const r = await runPairAgain(h.ctx, { pair: async (key) => { client = key.pubkey; h.close(); return { signer: h.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined });
    expect(r).toEqual({ ok: false, reason: 'closed', disconnect: { clientPubkey: client, shortNpub: npubShort(client) } });
    expect(h.closes).toBe(1);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(false);
  });
  it('a failed discard is tolerated when it is given up: a locked KeyStore keeps a key no link points at', async () => {
    const h = harness();
    const r = await runPairAgain(h.ctx, stuckPorts(h.signer));
    if (r.ok || !('retry' in r)) throw new Error('expected stuck');
    h.ks.get = async () => { throw Object.assign(new Error('locked'), { name: 'Locked' }); };
    await expect(r.cancel()).resolves.toBeUndefined();
    expect(h.closes).toBe(1);
  });
  it('giving up twice logs out once', async () => {
    const h = harness();
    const r = await runPairAgain(h.ctx, stuckPorts(h.signer));
    if (r.ok || !('retry' in r)) throw new Error('expected stuck');
    await Promise.all([r.cancel(), r.cancel()]);
    expect(h.logouts).toBe(1);
    expect(h.closes).toBe(1);
  });
  it('a signal that has already fired touches no slot', async () => {
    const h = harness();
    h.slots.set(SIGNER_KEY_NAME, utf8(BUNKER));
    const r = await runPairAgain(h.ctx, stuckPorts(h.signer), AbortSignal.abort());
    expect(r).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(true);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(false);
  });
});

// A give-up never lands inside a commit (spec 01 §2): it waits for one under way. Whichever came first decides: `signer` present still means `session` is the key it was paired with.
describe('a give-up and a commit that meet', () => {
  const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
  const REJECTED = () => Object.assign(new Error('x'), { name: 'SignerRejected' });
  /** Holds the next call of a KeyStore method for `name`. */
  function hold(h: ReturnType<typeof harness>, method: 'get' | 'put', name: string) {
    const entered = deferred(), release = deferred(), real = h.ks[method].bind(h.ks) as (...a: unknown[]) => Promise<unknown>;
    let armed = true;
    (h.ks as unknown as Record<string, unknown>)[method] = async (n: string, ...rest: unknown[]) => {
      if (armed && n === name) {
        armed = false;
        // A read answers with what was there when it was asked, a write lands when it is let go.
        const answer = method === 'get' ? await real(n, ...rest) : undefined;
        entered.resolve();
        await release.promise;
        return method === 'get' ? answer : real(n, ...rest);
      }
      return real(n, ...rest);
    };
    return { entered: entered.promise, release: release.resolve };
  }
  /** An attempt stuck on "Allow always", whose retry would pass. */
  async function stuck(h: ReturnType<typeof harness>, signal?: AbortSignal) {
    let checks = 0, client = '';
    const r = await runPairAgain(h.ctx, { pair: async (key) => { client = key.pubkey; return { signer: h.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => { if (++checks === 1) throw REJECTED(); } }, signal);
    if (r.ok || !('retry' in r)) throw new Error('expected stuck');
    return { r, client: () => client, checks: () => checks };
  }
  const gone = (client: string) => ({ ok: false, reason: 'pairing-failed', error: 'AbortError', disconnect: { clientPubkey: client, shortNpub: npubShort(client) } });

  it('a give-up during the last read wins: nothing is written or attached, and the attempt logs out and lets go of its key', async () => {
    const h = harness(), stop = new AbortController();
    const { r, client } = await stuck(h, stop.signal);
    const read = hold(h, 'get', SESSION_KEY_NAME);
    const retrying = r.retry();
    await read.entered;
    stop.abort();
    const givingUp = r.cancel();
    read.release();
    expect(await retrying).toEqual(gone(client()));
    await givingUp;
    expect(h.attached).toBe(0);
    expect(h.logouts).toBe(1);
    expect(h.closes).toBe(1);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(false);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(false);
  });

  it('the same with no signal: Cancel alone during the read', async () => {
    const h = harness();
    const { r, client } = await stuck(h);
    const read = hold(h, 'get', SESSION_KEY_NAME);
    const retrying = r.retry();
    await read.entered;
    const givingUp = r.cancel();
    read.release();
    expect(await retrying).toEqual(gone(client()));
    await givingUp;
    expect(h.attached).toBe(0);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(false);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(false);
  });

  it('a first pass ended during the last read stores nothing: re-tested after the read', async () => {
    const h = harness(), stop = new AbortController();
    const read = hold(h, 'get', SESSION_KEY_NAME);
    let client = '';
    const running = runPairAgain(h.ctx, { pair: async (key) => { client = key.pubkey; return { signer: h.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => undefined }, stop.signal);
    await read.entered;
    stop.abort();
    read.release();
    expect(await running).toEqual(gone(client));
    expect(h.attached).toBe(0);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(false);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(false);
  });

  it('a give-up during the write waits for it and loses: no logout, no discard, and the attempt ends connected', async () => {
    const h = harness(), stop = new AbortController();
    const { r } = await stuck(h, stop.signal);
    const write = hold(h, 'put', SIGNER_KEY_NAME);
    const retrying = r.retry();
    await write.entered;
    stop.abort();
    let given = false;
    const givingUp = r.cancel().then(() => { given = true; });
    await new Promise((next) => setTimeout(next, 10));
    expect(given, 'it waits for the commit').toBe(false);
    expect(h.logouts).toBe(0);
    write.release();
    expect(await retrying).toEqual({ ok: true });
    await givingUp;
    expect(h.attached).toBe(1);
    expect(h.logouts).toBe(0);
    expect(h.closes).toBe(0);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(true);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(true);
    // A give-up after it, however late, ends nothing.
    await r.cancel();
    expect(h.logouts).toBe(0);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(true);
  });

  it('a give-up during the write of a session closing under it: the link stands with its key for the next open', async () => {
    const h = harness();
    const { r } = await stuck(h);
    const write = hold(h, 'put', SIGNER_KEY_NAME);
    const retrying = r.retry();
    await write.entered;
    const givingUp = r.cancel();
    h.close();
    write.release();
    expect(await retrying).toEqual({ ok: false, reason: 'closed' });
    await givingUp;
    expect(h.logouts).toBe(0);
    expect(h.closes).toBe(1);
    expect(h.attached).toBe(0);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(true);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(true);
  });

  it('a write that fails gives up and names the row: logged out, key gone, nothing attached', async () => {
    const h = harness();
    const { r, client } = await stuck(h);
    const put = h.ks.put.bind(h.ks);
    h.ks.put = async (name, value) => { if (name === SIGNER_KEY_NAME) throw new Error('storage full'); return put(name, value); };
    expect(await r.retry()).toEqual({ ok: false, reason: 'pairing-failed', error: 'Unknown', disconnect: { clientPubkey: client(), shortNpub: npubShort(client()) } });
    expect(h.logouts).toBe(1);
    expect(h.closes).toBe(1);
    expect(h.attached).toBe(0);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(false);
  });

  it('a write that throws after the session closed is unknown: no logout, no discard, closed with the connection it made', async () => {
    const h = harness();
    const { r, client } = await stuck(h);
    const put = h.ks.put.bind(h.ks);
    h.ks.put = async (name, value) => { if (name === SIGNER_KEY_NAME) { await put(name, value); h.close(); throw Object.assign(new Error('locked'), { name: 'Locked' }); } return put(name, value); };
    expect(await r.retry()).toEqual({ ok: false, reason: 'closed', disconnect: { clientPubkey: client(), shortNpub: npubShort(client()) } });
    await r.cancel();
    expect(h.logouts).toBe(0);
    expect(h.closes).toBe(1);
    expect(h.attached).toBe(0);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(true);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(true);
  });

  it('a give-up waiting on a write that fails goes ahead, and logs out once', async () => {
    const h = harness();
    const { r } = await stuck(h);
    const put = h.ks.put.bind(h.ks);
    h.ks.put = async (name, value) => { if (name === SIGNER_KEY_NAME) throw new Error('storage full'); return put(name, value); };
    const write = hold(h, 'put', SIGNER_KEY_NAME);
    const retrying = r.retry();
    await write.entered;
    const givingUp = r.cancel();
    write.release();
    expect(await retrying).toMatchObject({ ok: false, reason: 'pairing-failed', error: 'Unknown' });
    await givingUp;
    expect(h.logouts).toBe(1);
    expect(h.slots.has(SIGNER_KEY_NAME)).toBe(false);
    expect(h.slots.has(SESSION_KEY_NAME)).toBe(false);
  });

  it('a retry pressed while a commit is under way joins it', async () => {
    const h = harness();
    const { r, checks } = await stuck(h);
    const write = hold(h, 'put', SIGNER_KEY_NAME);
    const retrying = r.retry();
    await write.entered;
    const again = r.retry();
    write.release();
    expect(await retrying).toEqual({ ok: true });
    expect(await again).toEqual({ ok: true });
    expect(h.logouts).toBe(0);
    // The failed first check and the one retry that began the commit: the second press joined it and asked nothing.
    expect(checks()).toBe(2);
  });
});

// A link that is replaced while it may still be good (a removal waits for a signer that doesn't answer, spec 01 §2).
describe('a new link in the place of one that is there', () => {
  const OLD_LINK = 'bunker://' + 'ef'.repeat(32) + '?relay=wss%3A%2F%2Frelay.example', text = (value: Uint8Array | undefined) => value === undefined ? null : new TextDecoder().decode(value);
  const replacing = () => {
    const h = harness(), order: string[] = [], seen = { ...h.ks }; h.slots.set(SESSION_KEY_NAME, otherValue()); h.slots.set(SIGNER_KEY_NAME, utf8(OLD_LINK));
    h.ks.put = async (name, value) => { order.push(`put ${name}`); await seen.put(name, value); }; h.ks.delete = async (name) => { order.push(`delete ${name}`); await seen.delete(name); };
    return { h, order, ctx: { ...h.ctx, ks: stagedSlots(h.ks) }, old: () => sameKey(h.slots) && text(h.slots.get(SIGNER_KEY_NAME)) === OLD_LINK };
  };
  it('the old one stays as it is until the new one is made and checked, then both slots change together', async () => {
    const x = replacing(); let client = ''; const kept: boolean[] = [];
    const r = await runPairAgain(x.ctx, { pair: async (key) => { client = key.pubkey; kept.push(x.old()); return { signer: x.h.signer, bunkerUri: BUNKER }; }, checkAllowAlways: async () => { kept.push(x.old()); } });
    expect({ r, kept, attached: x.h.attached, order: x.order }).toEqual({ r: { ok: true }, kept: [true, true], attached: 1, order: [`delete ${SIGNER_KEY_NAME}`, `put ${SESSION_KEY_NAME}`, `put ${SIGNER_KEY_NAME}`] });
    expect(text(x.h.slots.get(SIGNER_KEY_NAME))).toBe(BUNKER); expect(clientKeyFromSecret(fromHex(text(x.h.slots.get(SESSION_KEY_NAME))!, 32)).pubkey).toBe(client);
  });
  it('an attempt that fails, is given up, or reaches someone else leaves it as it was, and writes nothing', async () => {
    const other = { ...harness().signer, pubkey: 'dd'.repeat(32), close: () => undefined, logout: async () => undefined } as unknown as SessionSigner;
    const failing = replacing(); expect(await runPairAgain(failing.ctx, { pair: async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }, checkAllowAlways: async () => undefined })).toMatchObject({ ok: false, reason: 'pairing-failed' });
    const someone = replacing(); expect(await runPairAgain(someone.ctx, { pair: async () => ({ signer: other, bunkerUri: BUNKER }), checkAllowAlways: async () => undefined })).toMatchObject({ ok: false, reason: 'different-identity' });
    const stopped = replacing(), r = await runPairAgain(stopped.ctx, { pair: async () => ({ signer: stopped.h.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => { throw Object.assign(new Error('x'), { name: 'SignerRejected' }); } });
    if (r.ok || !('retry' in r)) throw new Error('expected stuck'); await r.cancel();
    for (const x of [failing, someone, stopped]) expect({ old: x.old(), order: x.order, attached: x.h.attached }).toEqual({ old: true, order: [], attached: 0 });
  });
  it('a write that fails puts it back, and the connection that was made is named', async () => {
    const x = replacing(), put = x.h.ks.put; let failed = false;
    x.h.ks.put = async (name, value) => { if (name === SIGNER_KEY_NAME && !failed) { failed = true; throw new Error('full'); } await put(name, value); };
    const r = await runPairAgain(x.ctx, { pair: async () => ({ signer: x.h.signer, bunkerUri: BUNKER }), checkAllowAlways: async () => undefined });
    expect(r).toMatchObject({ ok: false, reason: 'pairing-failed', disconnect: { shortNpub: expect.any(String) as string } }); expect({ failed, old: x.old(), logouts: x.h.logouts, attached: x.h.attached }).toEqual({ failed: true, old: true, logouts: 1, attached: 0 });
  });
});
