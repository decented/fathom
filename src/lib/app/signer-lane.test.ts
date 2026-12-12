import { describe, expect, it, vi } from 'vitest';
import type { EventTemplate, SignedEvent } from '../core';
import type { SessionSigner } from './runtime-ports';
import { createSignerLane } from './signer-lane';

// Spec 15 §3 Sessions (one signer lane per session, at most one real request out until the signer settles, background never waits on it)
// and 03 §3 (never stack a second prompt; a late answer to an earlier send is accepted), on a signer the test answers by hand.

const tpl = (n: number): EventTemplate => ({ kind: 4461, created_at: 1_800_000_000 + n, tags: [], content: '' });
const signedOf = (t: EventTemplate): SignedEvent => ({ ...t, id: `id${t.created_at}`, pubkey: 'p', sig: 's' }) as SignedEvent;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function handSigner() {
  const out: { t: EventTemplate; resolve(): void; reject(e: Error): void }[] = [];
  const signer = {
    pubkey: 'p',
    signEvent: (t: EventTemplate) =>
      new Promise<SignedEvent>((resolve, reject) => {
        out.push({ t, resolve: () => resolve(signedOf(t)), reject });
      }),
    nip44: { encrypt: async () => 'x', decrypt: async () => 'y' },
  } as unknown as SessionSigner;
  return { signer, out };
}

describe('the signer lane and the person (NIP-55, 01 §2)', () => {
  const deferred = (): Error => Object.assign(new Error('no answer'), { name: 'SignerUnavailable', deferred: true });

  it('says when the signer gave no answer without a screen, and when it answered again', async () => {
    const { signer, out } = handSigner();
    const noAnswer = vi.fn(), answered = vi.fn();
    const proxy = createSignerLane(() => signer, { noAnswer, answered }).proxy('p');
    const first = proxy.signEvent(tpl(1));
    await flush();
    out[0]!.reject(deferred());
    await expect(first).rejects.toMatchObject({ name: 'SignerUnavailable', deferred: true });
    expect(noAnswer).toHaveBeenCalledTimes(1);
    expect(answered).not.toHaveBeenCalled();
    const second = proxy.signEvent(tpl(2));
    await flush();
    out[1]!.resolve();
    await second;
    expect(answered).toHaveBeenCalledTimes(1);
    const third = proxy.signEvent(tpl(3));
    await flush();
    out[2]!.reject(Object.assign(new Error('no'), { name: 'SignerRejected' }));
    await expect(third).rejects.toMatchObject({ name: 'SignerRejected' });
    expect(answered).toHaveBeenCalledTimes(2);
  });

  it.each(['TimeoutError', 'SignerUnavailable'])('reports a settled %s as no answer, without changing the original error', async (name) => {
    const { signer, out } = handSigner();
    const noAnswer = vi.fn(), answered = vi.fn();
    const lane = createSignerLane(() => signer, { noAnswer, answered });
    const first = lane.proxy('p').signEvent(tpl(1));
    await flush();
    expect(noAnswer).not.toHaveBeenCalled();
    expect(lane.busy()).toBe(true);
    const error = Object.assign(new Error('TEST no answer'), { name });
    out[0]!.reject(error);
    await expect(first).rejects.toBe(error);
    await flush();
    expect(noAnswer).toHaveBeenCalledTimes(1);
    expect(answered).not.toHaveBeenCalled();
    expect(lane.busy()).toBe(false);
    const second = lane.proxy('p').signEvent(tpl(2));
    await flush();
    out[1]!.resolve();
    await second;
    expect(answered).toHaveBeenCalledTimes(1);
  });

  it.each(['AbortError', 'BadSignature', 'Error'])('%s is not a no-answer or a signer response', async (name) => {
    const { signer, out } = handSigner();
    const noAnswer = vi.fn(), answered = vi.fn();
    const proxy = createSignerLane(() => signer, { noAnswer, answered }).proxy('p');
    const first = proxy.signEvent(tpl(1));
    await flush();
    const error = Object.assign(new Error('TEST stopped'), { name });
    out[0]!.reject(error);
    await expect(first).rejects.toBe(error);
    expect(noAnswer).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
  });

  it.each(['TimeoutError', 'SignerUnavailable'])('caller abandonment alone says nothing; a later real %s settles before the next call can start', async (name) => {
    const { signer, out } = handSigner();
    const noAnswer = vi.fn(), answered = vi.fn();
    const lane = createSignerLane(() => signer, { noAnswer, answered });
    const abandoned = lane.proxy('p'), next = lane.proxy('p');
    const first = abandoned.signEvent(tpl(1)), second = next.signEvent(tpl(2));
    await flush();
    abandoned.abort();
    await expect(first).rejects.toMatchObject({ name: 'SignerUnavailable' });
    await flush();
    expect(noAnswer).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    expect(lane.busy()).toBe(true);
    expect(out).toHaveLength(1);
    out[0]!.reject(Object.assign(new Error('TEST real request ended'), { name }));
    await flush();
    expect(noAnswer).toHaveBeenCalledTimes(1);
    expect(out).toHaveLength(2);
    out[1]!.resolve();
    await second;
    await flush();
    expect(answered).toHaveBeenCalledTimes(1);
    expect(lane.busy()).toBe(false);
  });

  it.each(['TimeoutError', 'SignerUnavailable'])('closing the lane suppresses a late real %s notification', async (name) => {
    const { signer, out } = handSigner();
    const noAnswer = vi.fn(), answered = vi.fn();
    const lane = createSignerLane(() => signer, { noAnswer, answered });
    const proxy = lane.proxy('p'), first = proxy.signEvent(tpl(1));
    await flush();
    proxy.abort(); lane.close();
    await expect(first).rejects.toMatchObject({ name: 'SignerUnavailable' });
    out[0]!.reject(Object.assign(new Error('TEST real request ended after close'), { name }));
    await flush();
    expect(noAnswer).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    expect(lane.busy()).toBe(false);
  });

  it('no current signer rejects without describing a real unanswered request', async () => {
    const noAnswer = vi.fn(), answered = vi.fn();
    const lane = createSignerLane(() => null, { noAnswer, answered });
    await expect(lane.proxy('p').signEvent(tpl(1))).rejects.toMatchObject({ name: 'SignerUnavailable' });
    await flush();
    expect(noAnswer).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
    expect(lane.busy()).toBe(false);
  });

  it('a connection with its own "Allow always" check runs it on the lane; one without shows none (NIP-46 keeps its plain round trip)', async () => {
    const { signer } = handSigner();
    let connected: SessionSigner = signer;
    const proxy = createSignerLane(() => connected).proxy('p');
    expect(proxy.checkAllowAlways).toBeUndefined();
    const own = vi.fn(async () => undefined);
    connected = Object.assign({}, signer, { checkAllowAlways: own });
    await proxy.checkAllowAlways!();
    expect(own).toHaveBeenCalledOnce();
  });

  it('passes on whether a person has just asked, and a signer with no such thing has not', () => {
    const { signer } = handSigner();
    let connected: SessionSigner | null = signer;
    const proxy = createSignerLane(() => connected).proxy('p');
    expect(proxy.screenAllowed!()).toBe(false);
    connected = Object.assign(signer, { screenAllowed: () => true });
    expect(proxy.screenAllowed!()).toBe(true);
    connected = null;
    expect(proxy.screenAllowed!()).toBe(false);
  });
});

describe('the signer lane (15 §3 Sessions)', () => {
  it('sends one request at a time across proxies: the next waits for the signer to settle the one that is out', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const a = lane.proxy('p');
    const b = lane.proxy('p');
    const first = a.signEvent(tpl(1));
    const second = b.signEvent(tpl(2));
    await flush();
    expect(out.map((o) => o.t.created_at)).toEqual([1_800_000_001]); // only the first is on the signer
    expect(lane.busy()).toBe(true);
    out[0]!.resolve();
    await expect(first).resolves.toMatchObject({ id: 'id1800000001' });
    await flush();
    expect(out).toHaveLength(2);
    out[1]!.resolve();
    await second;
    await flush();
    expect(lane.busy()).toBe(false);
  });

  it("an abort rejects the caller at once but the lane stays busy until the signer settles; a request that waited is never sent after its abort", async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const child = lane.proxy('p');
    const own = lane.proxy('p');
    const waiter = lane.proxy('p');
    const gone = child.signEvent(tpl(1));
    const queued = waiter.signEvent(tpl(2));
    const ownReq = own.signEvent(tpl(3));
    await flush();
    child.abort();
    waiter.abort();
    await expect(gone).rejects.toMatchObject({ name: 'SignerUnavailable' });
    await expect(queued).rejects.toMatchObject({ name: 'SignerUnavailable' });
    await flush();
    expect(lane.busy()).toBe(true); // the real request is still out
    expect(out).toHaveLength(1);
    out[0]!.reject(Object.assign(new Error('late failure'), { name: 'TimeoutError' }));
    await flush();
    expect(out).toHaveLength(2); // the aborted waiter was skipped; the other caller's request went next
    expect(out[1]!.t.created_at).toBe(1_800_000_003);
    out[1]!.resolve();
    await ownReq;
    await flush();
    expect(lane.busy()).toBe(false);
  });

  it('keeps an answer that arrives after its caller gave up and returns it for the same template, once, without asking the signer again', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const child = lane.proxy('p');
    const gone = child.signEvent(tpl(1));
    gone.catch(() => undefined);
    await flush();
    child.abort();
    out[0]!.resolve(); // the signer answers after the abandon
    await flush();
    const again = await lane.proxy('p').signEvent(tpl(1));
    expect(again).toMatchObject({ id: 'id1800000001' });
    expect(out).toHaveLength(1);
    const other = lane.proxy('p').signEvent(tpl(1)); // consumed: a third ask goes to the signer
    await flush();
    expect(out).toHaveLength(2);
    out[1]!.resolve();
    await other;
  });

  it('drops a late answer once the lane is closed (spec 15 §3 closing clears memory)', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const child = lane.proxy('p');
    const gone = child.signEvent(tpl(1));
    gone.catch(() => undefined);
    await flush();
    child.abort();
    lane.close(); // the session closes while the signer's call is still out
    out[0]!.resolve();
    await flush();
    await expect(lane.proxy('p').signEvent(tpl(1))).rejects.toMatchObject({ name: 'SignerUnavailable' }); // nothing is served from the dropped answer
    expect(out).toHaveLength(1);
  });

  it('`begin` takes the lane for a job, refuses while it is taken, and `onFree` fires once after someone was turned away', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    let freed = 0;
    lane.onFree(() => void freed++);
    const release = lane.begin();
    expect(release).not.toBeNull();
    expect(lane.begin()).toBeNull();
    expect(lane.begin()).toBeNull();
    release!();
    expect(freed).toBe(1);
    expect(lane.busy()).toBe(false);
    // A real request out also holds the lane for jobs.
    const p = lane.proxy('p').signEvent(tpl(1));
    await flush();
    expect(lane.begin()).toBeNull();
    out[0]!.resolve();
    await p;
    await flush();
    expect(freed).toBe(2);
    // Nobody turned away, nothing to announce.
    const r2 = lane.begin();
    r2!();
    expect(freed).toBe(2);
  });

  it('answers SignerUnavailable while no signer is connected, and after the lane is closed', async () => {
    let s: SessionSigner | null = null;
    const lane = createSignerLane(() => s);
    await expect(lane.proxy('p').signEvent(tpl(1))).rejects.toMatchObject({ name: 'SignerUnavailable' });
    s = handSigner().signer;
    lane.close();
    await expect(lane.proxy('p').signEvent(tpl(1))).rejects.toMatchObject({ name: 'SignerUnavailable' });
  });
});

// Batch 25 (ruling C1, C2, C5, C8; tests 3, 7, T17): what the lane says to the sign queue about asking again, and what it records.
describe('the lane and "ask again" (batch 25)', () => {
  /** A connection whose mark the test sets. */
  function marked() {
    const { signer, out } = handSigner();
    const state = { mark: null as number | null };
    const connected = Object.assign(signer, { answeringMark: () => state.mark });
    return { signer: connected, out, state };
  }

  it('says no when there is no mark, and for a signer that has none (NIP-46, a fake)', () => {
    const { signer, state } = marked();
    const proxy = createSignerLane(() => signer).proxy('p');
    expect(proxy.mayAskAgain).toBeInstanceOf(Function);
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(false);
    state.mark = 4;
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(true); // positive control: a mark makes it say yes
    const plain = createSignerLane(() => handSigner().signer).proxy('p');
    expect(plain.mayAskAgain?.(tpl(1)) ?? false).toBe(false);
    expect(createSignerLane(() => null).proxy('p').mayAskAgain?.(tpl(1)) ?? false).toBe(false);
  });

  it('records each template once for each mark, when the real call starts; a new mark makes it due again (C1, keyed by the exact template)', async () => {
    const { signer, out, state } = marked();
    const lane = createSignerLane(() => signer);
    state.mark = 4;
    const proxy = lane.proxy('p');
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(true);
    const first = proxy.signEvent(tpl(1));
    first.catch(() => undefined);
    await flush();
    expect(out).toHaveLength(1);
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(false); // asked under mark 4
    expect(proxy.mayAskAgain?.(tpl(2))).toBe(true); // another template is its own
    out[0]!.reject(Object.assign(new Error('no answer'), { name: 'SignerUnavailable', deferred: true }));
    await flush();
    await expect(first).rejects.toBeDefined();
    // The record is the lane's, not a proxy's: another proxy (a child pass's, built on every look) sees it too.
    expect(lane.proxy('p').mayAskAgain?.(tpl(1))).toBe(false);
    state.mark = 5;
    expect(lane.proxy('p').mayAskAgain?.(tpl(1))).toBe(true);
    state.mark = null;
    expect(lane.proxy('p').mayAskAgain?.(tpl(2))).toBe(false);
  });

  it('a request that never reached the signer (its proxy aborted while waiting) is not recorded', async () => {
    const { signer, out, state } = marked();
    const lane = createSignerLane(() => signer);
    state.mark = 4;
    const holder = lane.proxy('p').signEvent(tpl(1));
    holder.catch(() => undefined);
    const waiting = lane.proxy('p');
    const queued = waiting.signEvent(tpl(2));
    queued.catch(() => undefined);
    await flush();
    waiting.abort();
    await expect(queued).rejects.toMatchObject({ name: 'SignerUnavailable' });
    out[0]!.resolve();
    await flush();
    expect(out).toHaveLength(1);
    expect(lane.proxy('p').mayAskAgain?.(tpl(2))).toBe(true);
  });

  it('says no on an aborted proxy and on a closed lane, and close() drops the record', async () => {
    const { signer, state } = marked();
    const lane = createSignerLane(() => signer);
    state.mark = 4;
    const aborted = lane.proxy('p');
    expect(aborted.mayAskAgain?.(tpl(1))).toBe(true);
    aborted.abort();
    expect(aborted.mayAskAgain?.(tpl(1))).toBe(false);
    const live = lane.proxy('p');
    lane.close();
    expect(live.mayAskAgain?.(tpl(1))).toBe(false);
  });

  it('B4 / T7: a kept late answer makes exactly its template due, and no other', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const child = lane.proxy('p');
    const gone = child.signEvent(tpl(1));
    gone.catch(() => undefined);
    await flush();
    child.abort();
    out[0]!.resolve(); // the signer answers after the abandon: kept
    await flush();
    const proxy = lane.proxy('p');
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(true);
    expect(proxy.mayAskAgain?.(tpl(2))).toBe(false); // a different template: not due
    const other = proxy.signEvent(tpl(2)); // and it is never given the kept answer: it goes to the signer
    other.catch(() => undefined);
    await flush();
    expect(out).toHaveLength(2);
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(true); // still kept for its own template
    out[1]!.resolve();
    await other;
    expect((await proxy.signEvent(tpl(1))).id).toBe('id1800000001');
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(false); // taken
    expect(out).toHaveLength(2);
  });

  it('tells its watcher when it keeps a late answer (C8), and only then', async () => {
    const { signer, out } = handSigner();
    const kept = vi.fn(), answered = vi.fn();
    const lane = createSignerLane(() => signer, { noAnswer: vi.fn(), answered, kept });
    const stays = lane.proxy('p').signEvent(tpl(1));
    await flush();
    out[0]!.resolve();
    await stays;
    expect(kept).not.toHaveBeenCalled(); // its caller was still there
    expect(lane.hasKept()).toBe(false);
    const child = lane.proxy('p');
    const gone = child.signEvent(tpl(2));
    gone.catch(() => undefined);
    await flush();
    child.abort();
    out[1]!.resolve();
    await flush();
    expect(kept).toHaveBeenCalledTimes(1);
    expect(lane.hasKept()).toBe(true);
    await lane.proxy('p').signEvent(tpl(2));
    expect(lane.hasKept()).toBe(false); // taken
  });

  // T17 as a pin on today's behaviour, through the lane's existing surface only (it passes on the unchanged lane).
  it('T17 (pin): the kept answer is one slot: a second late answer replaces the first; the first template then goes to the signer again', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const a = lane.proxy('p');
    a.signEvent(tpl(1)).catch(() => undefined);
    await flush();
    a.abort();
    out[0]!.resolve();
    await flush();
    const b = lane.proxy('p');
    b.signEvent(tpl(2)).catch(() => undefined);
    await flush();
    b.abort();
    out[1]!.resolve();
    await flush();
    expect((await lane.proxy('p').signEvent(tpl(2))).id).toBe('id1800000002');
    expect(out).toHaveLength(2);
    const again = lane.proxy('p').signEvent(tpl(1));
    again.catch(() => undefined);
    await flush();
    expect(out).toHaveLength(3);
    out[2]!.resolve();
    await again;
  });

  it('T17: the kept answer is one slot: a second late answer replaces the first, and the first template goes to the signer again', async () => {
    const { signer, out } = handSigner();
    const lane = createSignerLane(() => signer);
    const a = lane.proxy('p');
    const ra = a.signEvent(tpl(1));
    ra.catch(() => undefined);
    await flush();
    a.abort();
    out[0]!.resolve(); // the first late answer is kept
    await flush();
    const b = lane.proxy('p');
    const rb = b.signEvent(tpl(2));
    rb.catch(() => undefined);
    await flush();
    expect(out).toHaveLength(2);
    b.abort();
    out[1]!.resolve(); // the second replaces it
    await flush();
    const proxy = lane.proxy('p');
    expect(proxy.mayAskAgain?.(tpl(1))).toBe(false);
    expect(proxy.mayAskAgain?.(tpl(2))).toBe(true);
    expect((await proxy.signEvent(tpl(2))).id).toBe('id1800000002');
    expect(out).toHaveLength(2);
    const again = proxy.signEvent(tpl(1)); // its answer was replaced: this asks the signer
    again.catch(() => undefined);
    await flush();
    expect(out).toHaveLength(3);
    out[2]!.resolve();
    await again;
  });
});

describe('the lane tells its watch that requests moved (wait ruling §7 finding 7)', () => {
  it('tells it after the request has its place in the line: a request the watch starts at once goes after the one that told it', async () => {
    const { signer, out } = handSigner();
    const proxy: { current: ReturnType<ReturnType<typeof createSignerLane>['proxy']> | null } = { current: null };
    let told = 0;
    const lane = createSignerLane(() => signer, {
      noAnswer: () => undefined,
      answered: () => undefined,
      requestsChanged: () => {
        // A state listener that starts a request of its own, in the middle of being told.
        if (told++ === 0) proxy.current!.signEvent(tpl(2)).catch(() => undefined);
      },
    });
    proxy.current = lane.proxy('p');
    const first = proxy.current.signEvent(tpl(1));
    first.catch(() => undefined);
    await flush();
    expect(out.map((o) => o.t.created_at)).toEqual([tpl(1).created_at]);
    out[0]!.resolve();
    await flush();
    expect(out.map((o) => o.t.created_at)).toEqual([tpl(1).created_at, tpl(2).created_at]);
    out[1]!.resolve();
    await first;
  });
});
