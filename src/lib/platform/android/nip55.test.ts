import { nip19 } from 'nostr-tools';
import { finalizeEvent, getEventHash, getPublicKey } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventTemplate } from '../../core/ports';
import { SIGNER_TIMEOUT_MS } from '../browser/signer';
import { createNip55Signers, type Nip55Answer, type Nip55Bridge, type Nip55Request, type Nip55Status } from './nip55';

// The NIP-55 adapter over a fake of the FathomSigner plugin (spec 01 §2, 14 §3). Local test with a fake bridge: no phone, no My Signet. Answers are shaped as My Signet's `useNip55Server` and `Nip55Wire.resultExtras` send them, read at main 49e30cc.

const SECRET = new Uint8Array(32).fill(7), PERSON = getPublicKey(SECRET), OTHER_SECRET = new Uint8Array(32).fill(9), PEER = 'ab'.repeat(32);
const TEMPLATE: EventTemplate = { kind: 4461, created_at: 1_700_000_000, tags: [['v', '1']], content: 'a "batch" of 50% off' };

type Waiting = { args: Nip55Request; answer(a: Nip55Answer): void; fail(e: unknown): void };
/** How My Signet's provider answers a silent `get_public_key`, on connecting a stored link. By default it gives no answer. Those calls aren't in `waiting`. */
type WhoIs = (args: Nip55Request) => Promise<Nip55Answer>;
function fakeBridge(status: Nip55Status = 'ok', whoIs: WhoIs = async () => { throw failure('SignerDeferred'); }) {
  const waiting: Waiting[] = [], cancelled: string[] = [];
  let resets = 0, current: Nip55Status | Error = status;
  const bridge: Nip55Bridge = {
    status: async () => { if (current instanceof Error) throw current; return { state: current }; },
    request: (args) => (args.method === 'get_public_key' && args.asked !== true) ? whoIs(args) : new Promise((resolve, reject) => { waiting.push({ args, answer: resolve, fail: reject }); }),
    cancel: async ({ id }) => { cancelled.push(id); },
    reset: async () => { resets++; },
  };
  return { bridge, waiting, cancelled, resets: () => resets, setStatus: (s: Nip55Status | Error) => { current = s; } };
}
const failure = (code: string, message = 'x') => Object.assign(new Error(message), { code });
const signed = (t: EventTemplate, secret = SECRET) => finalizeEvent({ ...t, tags: t.tags.map((x) => [...x]) }, secret);
const tick = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
/** The next request the adapter has sent, once its awaits have run. */
const sent = async (f: ReturnType<typeof fakeBridge>, n = 0): Promise<Waiting> => {
  await vi.waitFor(() => { if (f.waiting.length <= n) throw new Error('nothing sent yet'); });
  return f.waiting[n]!;
};
const connected = async (f = fakeBridge()) => ({ f, signer: await createNip55Signers(f.bridge).connect({ person: PERSON }) });

describe('what the phone has', () => {
  it('passes the three states through; a bridge that fails, or says something else, is a fault and not absence', async () => {
    for (const s of ['ok', 'absent', 'untrusted'] as const) expect(await createNip55Signers(fakeBridge(s).bridge).status()).toBe(s);
    const f = fakeBridge(); f.setStatus(new Error('no plugin'));
    expect(await createNip55Signers(f.bridge).status()).toBe('fault');
    expect(await createNip55Signers(fakeBridge('nonsense' as Nip55Status).bridge).status()).toBe('fault');
  });

  it('connecting through a fault says so, and missing or untrusted says only that', async () => {
    const f = fakeBridge(); f.setStatus(new Error('no plugin'));
    await expect(createNip55Signers(f.bridge).connect({ person: PERSON })).rejects.toMatchObject({ name: 'SignerUnavailable', trouble: 'fault' });
    for (const s of ['absent', 'untrusted'] as const) {
      const failed = await createNip55Signers(fakeBridge(s).bridge).connect({ person: PERSON }).catch((e: unknown) => e as { name: string; trouble?: unknown });
      expect(failed).toMatchObject({ name: 'SignerUnavailable' });
      expect((failed as { trouble?: unknown }).trouble).toBeUndefined();
    }
  });

  it('clears what an earlier page left in the plugin, once', async () => {
    const f = fakeBridge(), signers = createNip55Signers(f.bridge);
    await signers.status(); await signers.status();
    expect(f.resets()).toBe(1);
  });
});

describe('the first approval', () => {
  it('asks for the key with exactly the ceiling Fathom pairs under, and no current user', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    const asked = await sent(f);
    expect(asked.args.method).toBe('get_public_key');
    expect(asked.args.currentUser).toBeUndefined();
    expect(JSON.parse(asked.args.permissions!)).toEqual([{ type: 'sign_event', kind: 4461 }, { type: 'sign_event', kind: 4464 }, { type: 'sign_event', kind: 4469 }, { type: 'nip44_encrypt' }, { type: 'nip44_decrypt' }]);
    asked.answer({ result: nip19.npubEncode(PERSON), via: 'intent' });
    expect((await paired).person).toBe(PERSON);
    expect((await paired).signer.pubkey).toBe(PERSON);
  });

  it('takes a hex key too', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    (await sent(f)).answer({ result: PERSON, via: 'intent' });
    expect((await paired).person).toBe(PERSON);
  });

  it('refuses an answer that is not one key', async () => {
    for (const bad of [{}, { result: '' }, { result: 'npub1notakey' }, { result: PERSON.toUpperCase() }, { result: nip19.noteEncode(PERSON) }]) {
      const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
      (await sent(f)).answer({ via: 'intent', ...bad });
      await expect(paired, JSON.stringify(bad)).rejects.toMatchObject({ name: 'SignerRejected' });
    }
  });

  it('an unknown or absent signer gets nothing: no request is sent', async () => {
    for (const s of ['absent', 'untrusted'] as const) {
      const f = fakeBridge(s);
      await expect(createNip55Signers(f.bridge).pair({})).rejects.toMatchObject({ name: 'SignerUnavailable' });
      await expect(createNip55Signers(f.bridge).connect({ person: PERSON })).rejects.toMatchObject({ name: 'SignerUnavailable' });
      expect(f.waiting).toEqual([]);
    }
  });

  it('a pairing aborted before it is sent sends nothing, and one aborted while waiting stops waiting', async () => {
    const before = fakeBridge(), stop = new AbortController();
    stop.abort();
    await expect(createNip55Signers(before.bridge).pair({ signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(before.waiting).toEqual([]);

    const during = fakeBridge(), later = new AbortController(), paired = createNip55Signers(during.bridge).pair({ signal: later.signal });
    const asked = await sent(during);
    later.abort();
    await expect(paired).rejects.toMatchObject({ name: 'AbortError' });
    expect(during.cancelled).toEqual([asked.args.id]);
  });
});

describe('connecting a stored link', () => {
  /** A silent `get_public_key` per My Signet's `planNip55`, read at main 49e30cc. `held`: the keys it serves. `grant`: Fathom's one grant. */
  const mySignet = (state: { held: string[]; grant?: { key: string; always: boolean }; denied?: boolean; locked?: boolean }) => {
    const asked: Nip55Request[] = [];
    const whoIs: WhoIs = async (args) => {
      asked.push(args);
      if (state.denied) throw failure('SignerRejected');
      if (state.locked || state.held.length === 0) throw failure('SignerDeferred');
      const named = args.currentUser ?? null;
      if (named !== null && !state.held.includes(named)) throw failure('SignerRejected');
      const remembered = state.grant && state.held.includes(state.grant.key) ? state.grant.key : null;
      const identity = named ?? remembered ?? state.held[0]!;
      if (state.grant?.always && state.grant.key === identity) return { result: nip19.npubEncode(identity), via: 'provider' };
      throw failure('SignerDeferred');
    };
    return { whoIs, asked };
  };
  const OTHER = getPublicKey(new Uint8Array(32).fill(9));
  const connecting = (whoIs: WhoIs, signal?: AbortSignal) => createNip55Signers(fakeBridge('ok', whoIs).bridge).connect({ person: PERSON, ...(signal ? { signal } : {}) });

  it('asks silently who is there, naming the person, and never for a screen', async () => {
    const m = mySignet({ held: [PERSON], grant: { key: PERSON, always: true } });
    expect((await connecting(m.whoIs)).pubkey).toBe(PERSON);
    expect(m.asked).toHaveLength(1);
    expect(m.asked[0]).toMatchObject({ method: 'get_public_key', currentUser: PERSON });
    expect(m.asked[0]!.asked).toBeUndefined();
    expect(m.asked[0]!.permissions).toBeUndefined();
  });

  it('no answer changes nothing: no grant, "Allow once", locked, or another person\'s grant', async () => {
    for (const state of [
      { held: [PERSON] },
      { held: [PERSON], grant: { key: PERSON, always: false } },
      { held: [PERSON], locked: true },
      { held: [] },
      // A second person pressed "Allow always": My Signet keeps one grant for each app (17 S25). It still holds this key, so this link is good.
      { held: [PERSON, OTHER], grant: { key: OTHER, always: true } },
    ]) {
      const m = mySignet(state);
      expect((await connecting(m.whoIs)).pubkey).toBe(PERSON);
      expect(m.asked).toHaveLength(1);
    }
  });

  it('a signer that can\'t be asked changes nothing either', async () => {
    for (const code of ['SignerUnavailable', 'TimeoutError', 'UNIMPLEMENTED']) {
      expect((await connecting(async () => { throw failure(code); })).pubkey).toBe(PERSON);
    }
  });

  it('switching the active persona changes nothing: the key is named, and every persona is served', async () => {
    const m = mySignet({ held: [OTHER, PERSON], grant: { key: PERSON, always: true } });
    expect((await connecting(m.whoIs)).pubkey).toBe(PERSON);
  });

  describe('what connect learns never clears anything: it only says what it can (the link is the person\'s to change)', () => {
    const asTrouble = (going: Promise<unknown>) => going.then(() => { throw new Error('it gave a signer'); }, (e: { name?: string; trouble?: unknown }) => ({ name: e.name, trouble: e.trouble }));

    it('a refusal followed by no answer tells nothing about the key: a guardian viewing a dependant, a key part-loaded, or one gone', async () => {
      // My Signet is viewing a dependant, so the guardian's key has no route. It answers no one with a grant for that key either.
      const viewing = mySignet({ held: [OTHER], grant: { key: PERSON, always: true } });
      expect(await asTrouble(connecting(viewing.whoIs))).toEqual({ name: 'SignerUnavailable', trouble: undefined });
      expect(viewing.asked.map((a) => a.currentUser)).toEqual([PERSON, undefined]);
      expect(viewing.asked.every((a) => a.asked === undefined)).toBe(true);
    });

    it.each(['SignerUnavailable', 'TimeoutError', 'SignerDeferred', 'UNIMPLEMENTED'])('a refusal followed by %s is the same', async (code) => {
      let n = 0;
      expect(await asTrouble(connecting(async () => { throw failure(n++ === 0 ? 'SignerRejected' : code); }))).toEqual({ name: 'SignerUnavailable', trouble: undefined });
    });

    it('a refusal followed by an answer that is no key tells nothing either', async () => {
      let n = 0;
      expect(await asTrouble(connecting(async () => { if (n++ === 0) throw failure('SignerRejected'); return { result: 'nonsense', via: 'provider' }; }))).toEqual({ name: 'SignerUnavailable', trouble: undefined });
    });

    it('a refusal followed by this person\'s own key connects', async () => {
      let n = 0;
      const signer = await connecting(async () => { if (n++ === 0) throw failure('SignerRejected'); return { result: nip19.npubEncode(PERSON), via: 'provider' }; });
      expect(signer.pubkey).toBe(PERSON);
    });

    it('refused twice is "Always deny", and says so', async () => {
      const m = mySignet({ held: [PERSON], denied: true });
      expect(await asTrouble(connecting(m.whoIs))).toEqual({ name: 'SignerUnavailable', trouble: 'refused' });
      expect(m.asked).toHaveLength(2);
    });

    it('My Signet answering as another key is reported, and no signer is handed out for that key', async () => {
      const moved = mySignet({ held: [OTHER], grant: { key: OTHER, always: true } });
      expect(await asTrouble(connecting(moved.whoIs))).toEqual({ name: 'SignerUnavailable', trouble: 'other-key' });
      expect(await asTrouble(connecting(async () => ({ result: nip19.npubEncode(OTHER), via: 'provider' })))).toEqual({ name: 'SignerUnavailable', trouble: 'other-key' });
    });
  });

  it('an answer that is no key changes nothing', async () => {
    expect((await connecting(async () => ({ result: 'nonsense', via: 'provider' }))).pubkey).toBe(PERSON);
  });

  it('an abort ends it', async () => {
    const stop = new AbortController();
    const going = connecting(() => new Promise(() => undefined), stop.signal);
    await tick();
    stop.abort();
    await expect(going).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('signing', () => {
  it('sends the template as JSON under the current user, and returns the checked event', async () => {
    const { f, signer } = await connected(), event = signed(TEMPLATE), asking = signer.signEvent(TEMPLATE);
    const asked = await sent(f);
    expect(asked.args).toMatchObject({ method: 'sign_event', currentUser: PERSON });
    expect(JSON.parse(asked.args.payload!)).toEqual({ ...TEMPLATE, pubkey: PERSON });
    asked.answer({ result: event.sig, event: JSON.stringify(event), via: 'provider' });
    expect(await asking).toEqual({ id: event.id, pubkey: PERSON, sig: event.sig, ...TEMPLATE });
  });

  it('builds the event from a bare signature, and checks it the same', async () => {
    const { f, signer } = await connected(), event = signed(TEMPLATE), asking = signer.signEvent(TEMPLATE);
    (await sent(f)).answer({ result: event.sig, event: '', via: 'provider' });
    expect((await asking).id).toBe(event.id);

    const other = signed(TEMPLATE, OTHER_SECRET), wrong = signer.signEvent(TEMPLATE);
    (await sent(f, 1)).answer({ result: other.sig, via: 'provider' });
    await expect(wrong).rejects.toMatchObject({ name: 'SignerRejected' });
  });

  it('refuses an answer from another key, with a bad signature, or for a different event', async () => {
    const good = signed(TEMPLATE);
    const changed = (over: Partial<EventTemplate>) => signed({ ...TEMPLATE, ...over });
    const answers: Nip55Answer[] = [
      { event: JSON.stringify(signed(TEMPLATE, OTHER_SECRET)), via: 'provider' },
      { event: JSON.stringify({ ...good, sig: '00'.repeat(64) }), via: 'provider' },
      { event: JSON.stringify({ ...good, id: getEventHash({ ...good, content: 'other' }) }), via: 'provider' },
      { event: JSON.stringify(changed({ content: 'other' })), via: 'provider' },
      { event: JSON.stringify(changed({ kind: 4464 })), via: 'provider' },
      { event: JSON.stringify(changed({ created_at: TEMPLATE.created_at + 1 })), via: 'provider' },
      { event: JSON.stringify(changed({ tags: [] })), via: 'provider' },
      { event: 'not json', via: 'provider' },
      { event: '[]', via: 'provider' },
      { via: 'provider' },
    ];
    for (const answer of answers) {
      const { f, signer } = await connected(), asking = signer.signEvent(TEMPLATE);
      (await sent(f)).answer(answer);
      await expect(asking, JSON.stringify(answer)).rejects.toMatchObject({ name: 'SignerRejected' });
    }
  });

  it('holds the ceiling itself, because My Signet treats the list as display only over NIP-55 (17 S19): another kind never reaches the bridge', async () => {
    const { f, signer } = await connected();
    // 30485 is the mode-3 statement: it needs a `pop` extra My Signet does not take (17 S20), so it is off the list until mode 3. 4465 is a child persona's session, which stays on NIP-46.
    for (const kind of [1, 4465, 30485, 21238, 0]) await expect(signer.signEvent({ ...TEMPLATE, kind }), String(kind)).rejects.toMatchObject({ name: 'SignerRejected' });
    expect(f.waiting).toEqual([]);
  });

  it('allows every kind on the list', async () => {
    for (const kind of [4461, 4464, 4469]) {
      const { f, signer } = await connected(), t = { ...TEMPLATE, kind }, event = signed(t), asking = signer.signEvent(t);
      (await sent(f)).answer({ event: JSON.stringify(event), via: 'intent' });
      expect((await asking).kind).toBe(kind);
    }
  });

  it('sends only the fields NIP-55 has: no `pop` is invented for a statement (02 §7, 17 S20)', async () => {
    const { f, signer } = await connected();
    void signer.signEvent(TEMPLATE).catch(() => undefined);
    void signer.nip44.encrypt(PEER, 'x').catch(() => undefined);
    await sent(f, 1);
    for (const w of f.waiting) expect(Object.keys(w.args).every((k) => ['id', 'method', 'payload', 'peer', 'currentUser', 'permissions', 'silentOnly'].includes(k))).toBe(true);
  });
});

describe('NIP-44', () => {
  it('sends the peer and the text under the current user, and returns the answer', async () => {
    const { f, signer } = await connected();
    const sealing = signer.nip44.encrypt(PEER, 'hello');
    const a = await sent(f);
    expect(a.args).toMatchObject({ method: 'nip44_encrypt', payload: 'hello', peer: PEER, currentUser: PERSON });
    a.answer({ result: 'sealed', via: 'provider' });
    expect(await sealing).toBe('sealed');
    const opening = signer.nip44.decrypt(PEER, 'sealed');
    const b = await sent(f, 1);
    expect(b.args).toMatchObject({ method: 'nip44_decrypt', payload: 'sealed', peer: PEER, currentUser: PERSON });
    b.answer({ result: 'hello', via: 'intent' });
    expect(await opening).toBe('hello');
  });

  it('an empty answer is a refusal', async () => {
    const { f, signer } = await connected(), sealing = signer.nip44.encrypt(PEER, 'hello');
    (await sent(f)).answer({ result: '', via: 'provider' });
    await expect(sealing).rejects.toMatchObject({ name: 'SignerRejected' });
  });
});

describe('a screen only when someone asked (the owner\'s ruling, 01 §2)', () => {
  it('a request nobody asked for may not show a screen, and says so by leaving the mark off', async () => {
    const { f, signer } = await connected(), asking = signer.signEvent(TEMPLATE);
    const a = await sent(f);
    expect(a.args.asked).toBeUndefined();
    a.answer({ event: JSON.stringify(signed(TEMPLATE)), via: 'provider' });
    await asking;
  });

  it('the first approval is the person\'s own action, so it may', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    const a = await sent(f);
    expect(a.args.asked).toBe(true);
    a.answer({ result: PERSON, via: 'intent' });
    await paired;
  });

  it('a tap lets one request show a screen, and only one', async () => {
    const { f, signer } = await connected();
    expect(signer.screenAllowed!()).toBe(false);
    signer.allowOneScreen!();
    expect(signer.screenAllowed!()).toBe(true);
    const first = signer.nip44.encrypt(PEER, 'x');
    const a = await sent(f);
    expect(a.args.asked).toBe(true);
    const second = signer.nip44.encrypt(PEER, 'y');
    const b = await sent(f, 1);
    expect(b.args.asked).toBeUndefined();
    a.answer({ result: 'one', via: 'intent' });
    b.fail(failure('SignerDeferred'));
    await first;
    await expect(second).rejects.toMatchObject({ name: 'SignerUnavailable', deferred: true });
    expect(signer.screenAllowed!()).toBe(false);
    const third = signer.nip44.encrypt(PEER, 'z');
    const c = await sent(f, 2);
    expect(c.args.asked).toBeUndefined();
    c.answer({ result: 'three', via: 'provider' });
    await third;
  });

  it('an answer from the provider used no screen, so the tap still stands', async () => {
    const { f, signer } = await connected();
    signer.allowOneScreen!();
    const first = signer.nip44.encrypt(PEER, 'x');
    (await sent(f)).answer({ result: 'one', via: 'provider' });
    await first;
    expect(signer.screenAllowed!()).toBe(true);
    const second = signer.nip44.encrypt(PEER, 'y');
    const b = await sent(f, 1);
    expect(b.args.asked).toBe(true);
    b.answer({ result: 'two', via: 'intent' });
    await second;
    expect(signer.screenAllowed!()).toBe(false);
  });

  it('backing out uses the tap: what comes next is silent again', async () => {
    const { f, signer } = await connected();
    signer.allowOneScreen!();
    const first = signer.nip44.encrypt(PEER, 'x');
    (await sent(f)).fail(failure('SignerDeferred'));
    await expect(first).rejects.toMatchObject({ name: 'SignerUnavailable', deferred: true });
    expect(signer.screenAllowed!()).toBe(false);
  });

  describe('the 30 seconds (clocks given by the test: nothing here races real time)', () => {
    const clocked = async () => {
      const clocks = { mono: 1_000, wall: 1_700_000_000_000 }, f = fakeBridge();
      const signer = await createNip55Signers(f.bridge, { monotonic: () => clocks.mono, wall: () => clocks.wall }).connect({ person: PERSON });
      return { clocks, f, signer };
    };

    it('a tap lapses, so a job much later is not taken for it', async () => {
      const { clocks, f, signer } = await clocked();
      signer.allowOneScreen!();
      clocks.mono += 29_999; clocks.wall += 29_999;
      expect(signer.screenAllowed!()).toBe(true);
      clocks.mono += 1; clocks.wall += 1;
      expect(signer.screenAllowed!()).toBe(false);
      const late = signer.nip44.encrypt(PEER, 'x');
      const a = await sent(f);
      expect(a.args.asked).toBeUndefined();
      a.answer({ result: 'one', via: 'provider' });
      await late;
    });

    it('stepping the clock back can\'t extend it: the monotonic clock ends it', async () => {
      const { clocks, signer } = await clocked();
      signer.allowOneScreen!();
      clocks.wall -= 3_600_000; clocks.mono += 30_000;
      expect(signer.screenAllowed!()).toBe(false);
    });

    it('a clock stepped back at all ends it: what it has run for can\'t be told', async () => {
      const { clocks, signer } = await clocked();
      signer.allowOneScreen!();
      clocks.wall -= 1;
      expect(signer.screenAllowed!()).toBe(false);
    });

    it('a phone that slept ends it, though the monotonic clock may stand still through a sleep', async () => {
      const { clocks, signer } = await clocked();
      signer.allowOneScreen!();
      clocks.wall += 30_000;
      expect(signer.screenAllowed!()).toBe(false);
    });

    it('an answer from the provider gives back only what was left: a tap that lapsed meanwhile stays lapsed', async () => {
      const { clocks, f, signer } = await clocked();
      signer.allowOneScreen!();
      const first = signer.nip44.encrypt(PEER, 'x');
      const a = await sent(f);
      expect(a.args.asked).toBe(true);
      clocks.mono += 30_000; clocks.wall += 30_000;
      a.answer({ result: 'one', via: 'provider' });
      await first;
      expect(signer.screenAllowed!()).toBe(false);
    });

    it('a newer tap is not overwritten by an older one given back', async () => {
      const { clocks, f, signer } = await clocked();
      signer.allowOneScreen!();
      const first = signer.nip44.encrypt(PEER, 'x');
      const a = await sent(f);
      clocks.mono += 20_000; clocks.wall += 20_000;
      signer.allowOneScreen!();
      a.answer({ result: 'one', via: 'provider' });
      await first;
      clocks.mono += 15_000; clocks.wall += 15_000;
      expect(signer.screenAllowed!()).toBe(true);
    });
  });

  it('closing drops a tap', async () => {
    const { signer } = await connected();
    signer.allowOneScreen!();
    await signer.close!();
    expect(signer.screenAllowed!()).toBe(false);
  });
});

describe('errors reach the app under the four names (14 §3)', () => {
  for (const [code, name] of [
    ['SignerRejected', 'SignerRejected'],
    ['SignerUnavailable', 'SignerUnavailable'],
    ['TimeoutError', 'TimeoutError'],
    ['AbortError', 'AbortError'],
    // The provider did not answer and no screen could be shown: "can't answer for now", retried like NIP-46's `serving paused`.
    ['SignerDeferred', 'SignerUnavailable'],
    // Fathom sent something the plugin will not carry: retrying would change nothing, so it is shown once.
    ['InvalidInput', 'SignerRejected'],
    // No plugin in this build, or a bridge failure: the transport.
    ['UNIMPLEMENTED', 'SignerUnavailable'],
    ['anything else', 'SignerUnavailable'],
  ] as const) {
    it(`${code} is ${name}`, async () => {
      const { f, signer } = await connected(), asking = signer.nip44.encrypt(PEER, 'x');
      (await sent(f)).fail(failure(code));
      await expect(asking).rejects.toMatchObject({ name });
    });
  }

  it('a failure that is not an Error is still one of the four', async () => {
    const { f, signer } = await connected(), asking = signer.nip44.encrypt(PEER, 'x');
    (await sent(f)).fail('gone');
    await expect(asking).rejects.toMatchObject({ name: 'SignerUnavailable' });
  });

  it('a bridge that throws as it is called is a failure of the call, not of the caller', async () => {
    const f = fakeBridge();
    f.bridge.request = () => { throw failure('SignerUnavailable'); };
    const signer = await createNip55Signers(f.bridge).connect({ person: PERSON });
    await expect(signer.nip44.encrypt(PEER, 'x')).rejects.toMatchObject({ name: 'SignerUnavailable' });
  });
});

describe('the 5-minute drop', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('after 5 minutes the call is TimeoutError and the plugin is told to drop it; a late answer goes nowhere', async () => {
    const f = fakeBridge(), signers = createNip55Signers(f.bridge);
    const signer = await signers.connect({ person: PERSON });
    let settled: unknown = 'waiting';
    const asking = signer.nip44.encrypt(PEER, 'x').then((v) => { settled = v; return v; }, (e) => { settled = e; throw e; });
    void asking.catch(() => undefined);
    await tick();
    const asked = f.waiting[0]!;
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS - 1);
    expect(settled).toBe('waiting');
    expect(f.cancelled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(asking).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(f.cancelled).toEqual([asked.args.id]);
    asked.answer({ result: 'late', via: 'intent' });
    await tick();
    expect((settled as Error).name).toBe('TimeoutError');
  });

  it('the sign-in is bound the same way', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    void paired.catch(() => undefined);
    await tick();
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    await expect(paired).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('a call that answers in time leaves no timer behind', async () => {
    const { f, signer } = await connected(), asking = signer.nip44.encrypt(PEER, 'x');
    await tick();
    f.waiting[0]!.answer({ result: 'y', via: 'provider' });
    await asking;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a plugin that cannot be told to drop it changes nothing', async () => {
    const f = fakeBridge();
    f.bridge.cancel = async () => { throw new Error('gone'); };
    const signer = await createNip55Signers(f.bridge).connect({ person: PERSON }), asking = signer.nip44.encrypt(PEER, 'x');
    void asking.catch(() => undefined);
    await tick();
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    await expect(asking).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('two calls at once', () => {
  it('each answer goes to its own call, in whichever order they come', async () => {
    const { f, signer } = await connected();
    const first = signer.nip44.encrypt(PEER, 'one'), second = signer.nip44.decrypt(PEER, 'two');
    const a = await sent(f), b = await sent(f, 1);
    expect(a.args.id).not.toBe(b.args.id);
    b.answer({ result: 'for two', via: 'provider' });
    expect(await second).toBe('for two');
    a.answer({ result: 'for one', via: 'intent' });
    expect(await first).toBe('for one');
  });

  it('one failing leaves the other waiting', async () => {
    const { f, signer } = await connected();
    const first = signer.nip44.encrypt(PEER, 'one'), second = signer.nip44.encrypt(PEER, 'two');
    const a = await sent(f), b = await sent(f, 1);
    a.fail(failure('SignerRejected'));
    await expect(first).rejects.toMatchObject({ name: 'SignerRejected' });
    b.answer({ result: 'fine', via: 'provider' });
    expect(await second).toBe('fine');
  });
});

describe('closing', () => {
  it('cancels every pending method on close and keeps late answers out of a replacement signer', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeBridge(), signers = createNip55Signers(f.bridge);
      const signer = await signers.connect({ person: PERSON });
      signer.allowOneScreen!();
      const old = [signer.signEvent(TEMPLATE), signer.nip44.encrypt(PEER, 'old plaintext'), signer.nip44.decrypt(PEER, 'old ciphertext')];
      // Attach rejection observers before close rejects all three operations.
      const ended = Promise.allSettled(old);
      await tick();
      expect(f.waiting.map(({ args }) => args.method)).toEqual(['sign_event', 'nip44_encrypt', 'nip44_decrypt']);
      expect(f.waiting.map(({ args }) => args.asked)).toEqual([true, undefined, undefined]);
      const oldRequests = [...f.waiting];
      await signer.close?.();
      expect((await ended).map((result) => result.status === 'rejected' ? (result.reason as Error).name : 'answered')).toEqual(['AbortError', 'AbortError', 'AbortError']);
      expect(f.cancelled).toEqual(oldRequests.map(({ args }) => args.id));
      expect(vi.getTimerCount()).toBe(0);

      const replacement = await signers.connect({ person: PERSON });
      const fresh = replacement.nip44.encrypt(PEER, 'new plaintext');
      let freshSettled = false;
      void fresh.then(() => { freshSettled = true; });
      await tick();
      expect(f.waiting).toHaveLength(4);
      const newRequest = f.waiting[3]!;
      expect(newRequest.args.asked).toBeUndefined();
      expect(oldRequests.map(({ args }) => args.id)).not.toContain(newRequest.args.id);
      oldRequests[2]!.answer({ result: 'old decrypt', via: 'provider' });
      oldRequests[0]!.answer({ event: JSON.stringify(signed(TEMPLATE)), via: 'intent' });
      oldRequests[1]!.answer({ result: 'old encrypt', via: 'provider' });
      await tick();
      expect(freshSettled).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      newRequest.answer({ result: 'new ciphertext', via: 'provider' });
      expect(await fresh).toBe('new ciphertext');
      await signer.close?.();
      expect(f.cancelled).toEqual(oldRequests.map(({ args }) => args.id));
      expect(vi.getTimerCount()).toBe(0);
      await replacement.close?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends what is waiting, tells the plugin, and refuses what comes after; closing twice is harmless', async () => {
    const { f, signer } = await connected(), waiting = signer.nip44.encrypt(PEER, 'x');
    const asked = await sent(f);
    await signer.close?.();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.cancelled).toEqual([asked.args.id]);
    await expect(signer.nip44.encrypt(PEER, 'y')).rejects.toMatchObject({ name: 'SignerUnavailable' });
    await signer.close?.();
    expect(f.waiting).toHaveLength(1);
  });

  it('has no logout: there is no NIP-46 row to end', async () => {
    const { signer } = await connected();
    expect(signer.logout).toBeUndefined();
  });
});

describe('the "Allow always" check (01 §2)', () => {
  it('round-trips to the person\'s own key silently, so it never switches to My Signet', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    (await sent(f)).answer({ result: PERSON, via: 'intent' });
    const { signer } = await paired, checking = signer.checkAllowAlways!();
    const a = await sent(f, 1);
    expect(a.args).toMatchObject({ method: 'nip44_encrypt', peer: PERSON, currentUser: PERSON });
    expect(a.args.asked).toBeUndefined();
    a.answer({ result: 'sealed', via: 'provider' });
    const b = await sent(f, 2);
    expect(b.args).toMatchObject({ method: 'nip44_decrypt', peer: PERSON, payload: 'sealed' });
    expect(b.args.asked).toBeUndefined();
    b.answer({ result: a.args.payload!, via: 'provider' });
    await expect(checking).resolves.toBeUndefined();
  });

  it('no silent answer means "Allow always" is off: SignerRejected, which the fix screen explains', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    (await sent(f)).answer({ result: PERSON, via: 'intent' });
    const checking = (await paired).signer.checkAllowAlways!();
    (await sent(f, 1)).fail(failure('SignerDeferred'));
    await expect(checking).rejects.toMatchObject({ name: 'SignerRejected' });
  });

  it('a first half answered silently gives the tap back, and the second half still may not use it', async () => {
    const { f, signer } = await connected();
    signer.allowOneScreen!();
    const check = signer.checkAllowAlways!();
    const a = await sent(f);
    expect(a.args).toMatchObject({ method: 'nip44_encrypt', asked: true });
    a.answer({ result: 'sealed', via: 'provider' });
    const b = await sent(f, 1);
    expect(b.args.asked).toBeUndefined();
    b.fail(failure('SignerDeferred'));
    await expect(check).rejects.toMatchObject({ name: 'SignerRejected' });
  });

  it('after a tap on the fix screen one screen may open, for the first half; the second half is still silent, so "Allow once" does not pass', async () => {
    const f = fakeBridge(), { signer } = await (async () => { const p = createNip55Signers(f.bridge).pair({}); (await sent(f)).answer({ result: PERSON, via: 'intent' }); return p; })();
    signer.allowOneScreen!();
    const once = signer.checkAllowAlways!();
    const a = await sent(f, 1);
    expect(a.args).toMatchObject({ method: 'nip44_encrypt', asked: true });
    a.answer({ result: 'sealed', via: 'intent' });
    const b = await sent(f, 2);
    expect(b.args.asked).toBeUndefined();
    b.fail(failure('SignerDeferred'));
    await expect(once).rejects.toMatchObject({ name: 'SignerRejected' });

    // "Allow always" this time: the second half answers silently, and the check passes.
    signer.allowOneScreen!();
    const always = signer.checkAllowAlways!();
    const c = await sent(f, 3);
    expect(c.args.asked).toBe(true);
    c.answer({ result: 'sealed', via: 'intent' });
    (await sent(f, 4)).answer({ result: c.args.payload!, via: 'provider' });
    await expect(always).resolves.toBeUndefined();
  });

  it('backing out of that screen reads as still off, and the next check with no tap opens nothing', async () => {
    const f = fakeBridge(), { signer } = await (async () => { const p = createNip55Signers(f.bridge).pair({}); (await sent(f)).answer({ result: PERSON, via: 'intent' }); return p; })();
    signer.allowOneScreen!();
    const backed = signer.checkAllowAlways!();
    (await sent(f, 1)).fail(failure('SignerDeferred'));
    await expect(backed).rejects.toMatchObject({ name: 'SignerRejected' });
    const again = signer.checkAllowAlways!();
    const next = await sent(f, 2);
    expect(next.args.asked).toBeUndefined();
    next.fail(failure('SignerDeferred'));
    await expect(again).rejects.toMatchObject({ name: 'SignerRejected' });
  });

  it('a signer that cannot be reached stays unreachable, and a wrong round trip is a refusal', async () => {
    const f = fakeBridge(), paired = createNip55Signers(f.bridge).pair({});
    (await sent(f)).answer({ result: PERSON, via: 'intent' });
    const { signer } = await paired;
    const unreachable = signer.checkAllowAlways!();
    (await sent(f, 1)).fail(failure('SignerUnavailable'));
    await expect(unreachable).rejects.toMatchObject({ name: 'SignerUnavailable' });
    const wrong = signer.checkAllowAlways!();
    (await sent(f, 2)).answer({ result: 'sealed', via: 'provider' });
    (await sent(f, 3)).answer({ result: 'something else', via: 'provider' });
    await expect(wrong).rejects.toMatchObject({ name: 'SignerRejected' });
  });
});

// Batch 25 (ruling B1, C4): a screen that returned a signed, checked event leaves the connection "freshly answering" for 30 seconds, as a mark id. Local test, a fake bridge and clocks the test moves.
describe('freshly answering: 30 seconds after a screen signed (batch 25 B1, C4)', () => {
  const OTHER_TEMPLATE: EventTemplate = { ...TEMPLATE, content: 'another batch' };
  const clocked = async () => {
    const clocks = { mono: 1_000, wall: 1_700_000_000_000 }, f = fakeBridge();
    const signer = await createNip55Signers(f.bridge, { monotonic: () => clocks.mono, wall: () => clocks.wall }).connect({ person: PERSON });
    return { clocks, f, signer };
  };
  const mark = (signer: { answeringMark?(): number | null }): number | null | undefined => signer.answeringMark?.();
  /** One sign_event answered as given: the request is the `n`th the bridge has had. */
  const answerSign = async (f: ReturnType<typeof fakeBridge>, signer: Awaited<ReturnType<typeof connected>>['signer'], n: number, answer: Nip55Answer | Error, template = TEMPLATE) => {
    const asking = signer.signEvent(template);
    const a = await sent(f, n);
    if (answer instanceof Error) a.fail(answer); else a.answer(answer);
    return asking;
  };
  const intent = (t: EventTemplate = TEMPLATE): Nip55Answer => ({ event: JSON.stringify(signed(t)), via: 'intent' });
  const provider = (t: EventTemplate = TEMPLATE): Nip55Answer => ({ event: JSON.stringify(signed(t)), via: 'provider' });

  it('an intent answer that signed sets a mark; a provider answer neither sets nor extends it; each new mark has a new id', async () => {
    const { clocks, f, signer } = await clocked();
    expect(mark(signer)).toBeNull();
    await answerSign(f, signer, 0, provider());
    expect(mark(signer)).toBeNull(); // a provider answer does not set it
    await answerSign(f, signer, 1, intent());
    const first = mark(signer);
    expect(first).toEqual(expect.any(Number));
    clocks.mono += 20_000; clocks.wall += 20_000;
    await answerSign(f, signer, 2, provider());
    expect(mark(signer)).toBe(first); // ...nor extends it
    clocks.mono += 9_999; clocks.wall += 9_999;
    expect(mark(signer)).toBe(first);
    clocks.mono += 1; clocks.wall += 1;
    expect(mark(signer)).toBeNull(); // 30 s after the intent answer, not after the provider's
    await answerSign(f, signer, 3, intent());
    expect(mark(signer)).toEqual(expect.any(Number));
    expect(mark(signer)).not.toBe(first);
  });

  it('a replaced connection of the same factory never repeats a mark id an earlier one gave (the lane and the runtime keep records by id that outlive the connection)', async () => {
    const clocks = { mono: 1_000, wall: 1_700_000_000_000 }, f = fakeBridge();
    const signers = createNip55Signers(f.bridge, { monotonic: () => clocks.mono, wall: () => clocks.wall });
    const first = await signers.connect({ person: PERSON });
    await answerSign(f, first, 0, intent());
    const earlier = mark(first);
    expect(earlier).toEqual(expect.any(Number)); // positive control: the first connection has a mark
    await first.close?.();
    const second = await signers.connect({ person: PERSON });
    await answerSign(f, second, 1, intent());
    const later = mark(second);
    expect(later).toEqual(expect.any(Number));
    expect(later).not.toBe(earlier);
  });

  it('the mark is not a tap: it sets, restores and consumes none, and asking for it takes none', async () => {
    const { f, signer } = await clocked();
    signer.allowOneScreen!();
    await answerSign(f, signer, 0, intent()); // the request took the tap (one tap, one screen)
    expect(mark(signer)).toEqual(expect.any(Number)); // positive control: there is a mark
    expect(signer.screenAllowed!()).toBe(false); // ...and it did not give the tap back
    const next = signer.signEvent(OTHER_TEMPLATE);
    const b = await sent(f, 1);
    expect(b.args.asked).toBeUndefined(); // under the mark a request is still silent
    b.answer(provider(OTHER_TEMPLATE));
    await next;
    expect(signer.screenAllowed!()).toBe(false);
    signer.allowOneScreen!();
    expect(mark(signer)).toEqual(expect.any(Number));
    expect(signer.screenAllowed!()).toBe(true); // reading the mark spent no tap
  });

  describe('4b: no mark from a screen that did not sign', () => {
    it.each([
      ['a cancel', failure('SignerDeferred')],
      ['a refusal', failure('SignerRejected')],
      ['an error', failure('Whatever')],
    ])('%s', async (_name, error) => {
      const { f, signer } = await clocked();
      signer.allowOneScreen!();
      await expect(answerSign(f, signer, 0, error)).rejects.toBeInstanceOf(Error);
      expect(mark(signer)).toBeNull();
      signer.allowOneScreen!();
      await answerSign(f, signer, 1, intent());
      expect(mark(signer)).toEqual(expect.any(Number)); // positive control: a signed screen answer does set one
    });
  });

  describe('T13: no mark from an answer the adapter refuses, or from one that is not a signature', () => {
    it.each([
      ['the wrong event', () => intent(OTHER_TEMPLATE)],
      ['the wrong key', () => ({ event: JSON.stringify(signed(TEMPLATE, OTHER_SECRET)), via: 'intent' as const })],
      ['an empty result', () => ({ via: 'intent' as const })],
    ])('an intent answer with %s', async (_name, make) => {
      const { f, signer } = await clocked();
      await expect(answerSign(f, signer, 0, make())).rejects.toMatchObject({ name: 'SignerRejected' });
      expect(mark(signer)).toBeNull();
      await answerSign(f, signer, 1, intent());
      expect(mark(signer)).toEqual(expect.any(Number)); // positive control
    });

    it('a NIP-44 answer by intent, the first half of the "Allow always" check, sets none', async () => {
      const { f, signer } = await clocked();
      signer.allowOneScreen!();
      const sealed = signer.nip44.encrypt(PEER, 'x');
      (await sent(f)).answer({ result: 'sealed', via: 'intent' });
      await sealed;
      expect(mark(signer)).toBeNull();
      await answerSign(f, signer, 1, intent());
      expect(mark(signer)).toEqual(expect.any(Number)); // positive control
    });

    it('an answer that comes after the signer was closed sets none', async () => {
      const { f, signer } = await clocked();
      const asking = signer.signEvent(TEMPLATE);
      const a = await sent(f);
      await signer.close!();
      a.answer(intent());
      await expect(asking).rejects.toMatchObject({ name: 'AbortError' });
      expect(mark(signer)).toBeNull();
      const live = await clocked();
      await answerSign(live.f, live.signer, 0, intent());
      expect(mark(live.signer)).toEqual(expect.any(Number)); // positive control
    });
  });

  describe('T14: timed like a tap, by two clocks', () => {
    const marked = async () => {
      const x = await clocked();
      await answerSign(x.f, x.signer, 0, intent());
      expect(mark(x.signer)).toEqual(expect.any(Number)); // every case starts with a mark
      return x;
    };
    it('a wall clock stepped back ends it, at all', async () => {
      const { clocks, signer } = await marked();
      clocks.wall -= 1;
      expect(mark(signer)).toBeNull();
    });
    it('a monotonic clock that stands still while the wall clock passes 30 s ends it', async () => {
      const { clocks, signer } = await marked();
      clocks.wall += 29_999;
      expect(mark(signer)).toEqual(expect.any(Number));
      clocks.wall += 1;
      expect(mark(signer)).toBeNull();
    });
    it('a wall clock that stands still while the monotonic clock passes 30 s ends it', async () => {
      const { clocks, signer } = await marked();
      clocks.mono += 30_000;
      expect(mark(signer)).toBeNull();
    });
    it('closing the signer ends it', async () => {
      const { signer } = await marked();
      await signer.close!();
      expect(mark(signer)).toBeNull();
    });
  });
});
