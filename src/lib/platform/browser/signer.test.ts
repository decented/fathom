import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientKey } from '../../core/events/fact-event';
import relays from '../../app/signer-relays.json';

// signet-login is mocked at the module boundary (plan Task 5). The real URI builder stays, so the URI tests see real encoding.
const lib = vi.hoisted(() => ({
  createBunkerSigner: vi.fn(),
  createBunkerSignerFromNostrConnect: vi.fn(),
}));
vi.mock('signet-login', async (importOriginal) => {
  const actual = await importOriginal<typeof import('signet-login')>();
  return { buildNostrConnectUri: actual.buildNostrConnectUri, createBunkerSigner: lib.createBunkerSigner, createBunkerSignerFromNostrConnect: lib.createBunkerSignerFromNostrConnect };
});

import { CHILD_SIGNER_PERMS, checkAllowAlways, LOGOUT_WAIT_MS, mapSignerError, pairBunker, pairSigner, ping, reconnectSigner, SIGNER_PERMS, SIGNER_TIMEOUT_MS } from './signer';

const PUB = 'a'.repeat(64);
const SIGNER_PUB = 'b'.repeat(64);
const PEER = 'c'.repeat(64);
const BUNKER = `bunker://${SIGNER_PUB}?relay=wss%3A%2F%2Fnos.lol&secret=s`;
const TEMPLATE = { kind: 4461, created_at: 1, tags: [] as string[][], content: 'x' };

/** A device key that is a real secp256k1 scalar, so the real URI builder and any later checks accept it. */
function deviceKey(): ClientKey {
  const secretKey = new Uint8Array(32).map((_, i) => i + 1);
  return { secretKey, pubkey: PUB } as ClientKey;
}

/** A stand-in for signet-login's BunkerSignerImpl whose requests the test controls. */
function fakeInner(over: Partial<Record<'signEvent' | 'encrypt' | 'decrypt' | 'ping' | 'logout' | 'close', (...a: never[]) => Promise<unknown>>> = {}) {
  return {
    pubkey: SIGNER_PUB,
    bunkerUri: BUNKER,
    signEvent: vi.fn(over.signEvent ?? (async (t: typeof TEMPLATE) => ({ ...t, id: '1'.repeat(64), pubkey: SIGNER_PUB, sig: '2'.repeat(128) }))),
    nip44: { encrypt: vi.fn(over.encrypt ?? (async (_p: string, t: string) => `ct:${t}`)), decrypt: vi.fn(over.decrypt ?? (async (_p: string, c: string) => c.slice(3))) },
    nip46: { ping: vi.fn(over.ping ?? (async () => {})), logout: vi.fn(over.logout ?? (async () => {})) },
    close: vi.fn(over.close ?? (async () => {})),
  };
}
type Inner = ReturnType<typeof fakeInner>;
const settle = (p: Promise<unknown>) => p.then(() => undefined, (e: Error) => e);
const never = () => new Promise<never>(() => {});

beforeEach(() => {
  lib.createBunkerSigner.mockReset();
  lib.createBunkerSignerFromNostrConnect.mockReset();
});
afterEach(() => vi.useRealTimers());

async function connected(inner: Inner = fakeInner(), device = deviceKey()) {
  lib.createBunkerSigner.mockResolvedValue(inner);
  const signer = await reconnectSigner({ client: device, bunkerUri: BUNKER });
  return { signer, inner, device };
}

describe('error names (14 §3)', () => {
  // [what signet-login throws, the name 14 §3 requires]
  const TABLE: [string, string][] = [
    ['nip46-sign_event-timeout', 'TimeoutError'],
    ['nip46-nip44_decrypt-timeout', 'TimeoutError'],
    ['nip46-connect-timeout', 'TimeoutError'],
    ['nostrconnect-timeout', 'TimeoutError'],
    ['bunker-connect-timeout', 'TimeoutError'],
    ['nip46-sign_event-publish-failed', 'SignerUnavailable'],
    ['nip46-ping-publish-failed', 'SignerUnavailable'],
    ['bunker-closed', 'SignerUnavailable'],
    // My Signet's replies, exact strings from its source (useBunkerServer.ts), mapped by 14 §3: transient ones retry, the rest are refusals.
    ['serving paused', 'SignerUnavailable'],
    ['serving stopped', 'SignerUnavailable'],
    ['busy', 'SignerUnavailable'],
    ['rate limited', 'SignerUnavailable'],
    ['not connected', 'SignerRejected'],
    ['permission not granted', 'SignerRejected'],
    ['user denied', 'SignerRejected'],
    ['method not supported', 'SignerRejected'],
    ['approve requested permissions with nostrconnect', 'SignerRejected'],
    ['ask your guardian — this account cannot do that', 'SignerRejected'],
    ['ask your guardian — this account cannot sign this', 'SignerRejected'],
    ['invalid-request-timeout', 'SignerRejected'],
    ['this signer is not open anymore, create a new one', 'SignerUnavailable'],
    ['nostrconnect-subscription-closed', 'SignerUnavailable'],
    ['nostrconnect-aborted', 'AbortError'],
    // The signer's own refusal arrives verbatim as the message.
    ['unauthorized', 'SignerRejected'],
    ['permission denied', 'SignerRejected'],
    ['user rejected', 'SignerRejected'],
    // Not in the 14 §3 table: local validation and malformed replies are not retryable, so they are refusals.
    ['invalid-bunker-uri', 'SignerRejected'],
    ['empty-bunker-uri', 'SignerRejected'],
    ['invalid-nostrconnect-uri', 'SignerRejected'],
    ['nostrconnect-client-pubkey-mismatch', 'SignerRejected'],
    ['relay-url-required', 'SignerRejected'],
    ['invalid-relay-url', 'SignerRejected'],
    ['nostrconnect-secret-required', 'SignerRejected'],
    ['invalid-client-secret-key', 'SignerRejected'],
    ['invalid-pubkey-from-bunker', 'SignerRejected'],
    ['event returned from bunker is improperly signed: {}', 'SignerRejected'],
    ['result is not pong: nope', 'SignerRejected'],
  ];

  it.each(TABLE)('request failure %s -> %s', async (message, name) => {
    const { signer } = await connected(
      fakeInner({ signEvent: async () => Promise.reject(new Error(message)), encrypt: async () => Promise.reject(new Error(message)), decrypt: async () => Promise.reject(new Error(message)), ping: async () => Promise.reject(new Error(message)) }),
    );
    for (const call of [() => signer.signEvent(TEMPLATE), () => signer.nip44.encrypt(PEER, 'x'), () => signer.nip44.decrypt(PEER, 'ct:x'), () => signer.ping()]) {
      const e = await settle(call());
      expect(e?.name).toBe(name);
      expect(e?.message).toBe(message);
    }
  });

  it.each(TABLE)('pairing failure %s -> %s', async (message, name) => {
    lib.createBunkerSignerFromNostrConnect.mockRejectedValue(new Error(message));
    const e = await settle(pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri: () => {} }));
    expect(e?.name).toBe(name);
  });

  it.each(TABLE)('reconnect failure %s -> %s', async (message, name) => {
    lib.createBunkerSigner.mockRejectedValue(new Error(message));
    expect((await settle(reconnectSigner({ client: deviceKey(), bunkerUri: BUNKER })))?.name).toBe(name);
    expect((await settle(pairBunker({ client: deviceKey(), bunkerUri: BUNKER })))?.name).toBe(name);
  });

  it('a non-Error rejection is a refusal, with the text kept', () => {
    const e = mapSignerError('connection failure: connection timed out');
    expect(e.name).toBe('SignerRejected');
    expect(e.message).toBe('connection failure: connection timed out');
  });

  it('an error already carrying one of the four names passes through unchanged', () => {
    const e = new DOMException('gone', 'AbortError');
    expect(mapSignerError(e)).toBe(e);
  });

  it('keeps the original error as the cause', () => {
    const original = new Error('unauthorized');
    expect(mapSignerError(original).cause).toBe(original);
  });
});

describe('the 5-minute ceiling (14 §3)', () => {
  it('is 5 minutes', () => expect(SIGNER_TIMEOUT_MS).toBe(300_000));

  it.each([
    ['signEvent', (s: Awaited<ReturnType<typeof connected>>['signer']) => s.signEvent(TEMPLATE)],
    ['nip44.encrypt', (s: Awaited<ReturnType<typeof connected>>['signer']) => s.nip44.encrypt(PEER, 'x')],
    ['nip44.decrypt', (s: Awaited<ReturnType<typeof connected>>['signer']) => s.nip44.decrypt(PEER, 'x')],
    ['ping', (s: Awaited<ReturnType<typeof connected>>['signer']) => s.ping()],
  ])('a hung %s becomes TimeoutError at 5 minutes, not before', async (_n, call) => {
    vi.useFakeTimers();
    const { signer } = await connected(fakeInner({ signEvent: never, encrypt: never, decrypt: never, ping: never }));
    const result = settle(call(signer));
    let done = false;
    void result.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result)?.name).toBe('TimeoutError');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a request that answers in time leaves no timer behind', async () => {
    vi.useFakeTimers();
    const { signer } = await connected();
    await signer.signEvent(TEMPLATE);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a hung pairing becomes TimeoutError at 5 minutes and the library is told to stop', async () => {
    vi.useFakeTimers();
    let abort: AbortSignal | undefined;
    lib.createBunkerSignerFromNostrConnect.mockImplementation((i: { abortSignal: AbortSignal }) => {
      abort = i.abortSignal;
      return never();
    });
    const result = settle(pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri: () => {} }));
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS - 1);
    expect(abort?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result)?.name).toBe('TimeoutError');
    expect(abort?.aborted).toBe(true);
  });

  it('a hung reconnect becomes TimeoutError at 5 minutes', async () => {
    vi.useFakeTimers();
    lib.createBunkerSigner.mockImplementation(never);
    const result = settle(reconnectSigner({ client: deviceKey(), bunkerUri: BUNKER }));
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    expect((await result)?.name).toBe('TimeoutError');
  });

  it('a signer that arrives after the ceiling is closed and its key copy zeroed', async () => {
    vi.useFakeTimers();
    const inner = fakeInner();
    let copy: Uint8Array | undefined;
    let arrive!: (s: Inner) => void;
    lib.createBunkerSigner.mockImplementation((i: { clientSecretKey: Uint8Array }) => {
      copy = i.clientSecretKey;
      return new Promise((r) => (arrive = r));
    });
    const device = deviceKey();
    const result = settle(reconnectSigner({ client: device, bunkerUri: BUNKER }));
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    expect((await result)?.name).toBe('TimeoutError');
    arrive(inner);
    await vi.advanceTimersByTimeAsync(0);
    expect(inner.close).toHaveBeenCalledOnce();
    expect(copy?.every((b) => b === 0)).toBe(true);
    expect(device.secretKey).toEqual(deviceKey().secretKey);
  });
});

describe('logout (spec 01 §2)', () => {
  it('reaches the library, and a Signet that does not answer holds nothing up past the wait', async () => {
    const { signer, inner } = await connected(fakeInner());
    await signer.logout!();
    expect(inner.nip46.logout).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    try {
      const hung = await connected(fakeInner({ logout: never }));
      let settled = false;
      const going = hung.signer.logout!().then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(LOGOUT_WAIT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await going;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('abort (14 §3)', () => {
  it('an abort while signet-login is still loading never reaches the library', async () => {
    const ctl = new AbortController();
    const result = settle(pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri: () => {}, signal: ctl.signal }));
    ctl.abort(); // before the dynamic import has resolved
    expect((await result)?.name).toBe('AbortError');
    await new Promise((r) => setTimeout(r, 10)); // let the import finish
    expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
  });

  it('aborting a pairing is AbortError and stops the library', async () => {
    let abort: AbortSignal | undefined;
    lib.createBunkerSignerFromNostrConnect.mockImplementation((i: { abortSignal: AbortSignal }) => {
      abort = i.abortSignal;
      return never();
    });
    const ctl = new AbortController();
    const result = settle(pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri: () => {}, signal: ctl.signal }));
    await vi.waitFor(() => expect(abort).toBeDefined()); // signet-login loads on first use, so the library is called a moment later
    ctl.abort();
    expect((await result)?.name).toBe('AbortError');
    expect(abort?.aborted).toBe(true);
  });

  it('an already-aborted signal fails at once without showing a URI or calling the library', async () => {
    const onUri = vi.fn();
    const ctl = new AbortController();
    ctl.abort();
    expect((await settle(pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri, signal: ctl.signal })))?.name).toBe('AbortError');
    expect((await settle(pairBunker({ client: deviceKey(), bunkerUri: BUNKER, signal: ctl.signal })))?.name).toBe('AbortError');
    expect(onUri).not.toHaveBeenCalled();
    expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
    expect(lib.createBunkerSigner).not.toHaveBeenCalled();
  });

  it('the library reporting nostrconnect-aborted is AbortError', async () => {
    lib.createBunkerSignerFromNostrConnect.mockRejectedValue(new Error('nostrconnect-aborted'));
    expect((await settle(pairSigner({ client: deviceKey(), relays, origin: 'https://x.example', onUri: () => {} })))?.name).toBe('AbortError');
  });
});

describe('pairing (plan decision 9)', () => {
  it('builds a URI with the device pubkey, exactly the five perms (01 §2), the name, the origin and the supplied relays', async () => {
    const inner = fakeInner();
    lib.createBunkerSignerFromNostrConnect.mockResolvedValue(inner);
    const uris: string[] = [];
    const { signer, bunkerUri } = await pairSigner({ client: deviceKey(), relays, origin: 'https://fathom.example', onUri: (u) => uris.push(u) });
    expect(uris).toHaveLength(1);
    const u = new URL(uris[0]!);
    expect(u.protocol).toBe('nostrconnect:');
    expect(u.hostname).toBe(PUB);
    const perms = ['sign_event:4461', 'sign_event:4464', 'sign_event:4469', 'nip44_encrypt', 'nip44_decrypt'];
    expect(u.searchParams.get('perms')?.split(',')).toEqual(perms);
    expect([...SIGNER_PERMS]).toEqual(perms);
    expect(u.searchParams.get('name')).toBe('Fathom');
    expect(u.searchParams.get('url')).toBe('https://fathom.example');
    expect(u.searchParams.getAll('relay')).toEqual(relays);
    expect(u.searchParams.get('secret')).toMatch(/^[0-9a-f]{32}$/);
    expect(bunkerUri).toBe(BUNKER);
    expect(signer.pubkey).toBe(SIGNER_PUB);
    const given = lib.createBunkerSignerFromNostrConnect.mock.calls[0]![0];
    expect(given.uri).toBe(uris[0]);
    expect(given.timeoutMs).toBe(SIGNER_TIMEOUT_MS);
    expect(given.requestTimeoutMs).toBe(SIGNER_TIMEOUT_MS);
    expect(Object.keys(given).sort()).toEqual(['abortSignal', 'clientSecretKey', 'requestTimeoutMs', 'timeoutMs', 'uri']);
  });

  it('each scope\'s URI carries exactly its list', async () => {
    lib.createBunkerSignerFromNostrConnect.mockResolvedValue(fakeInner());
    const uris: string[] = [];
    const base = { client: deviceKey(), relays, origin: 'https://x.example', onUri: (u: string) => uris.push(u) };
    const a = await pairSigner(base);
    const b = await pairSigner({ ...base, scope: 'identity' });
    const c = await pairSigner({ ...base, scope: 'child' });
    const perms = (i: number) => new URL(uris[i]!).searchParams.get('perms');
    expect(perms(0)).toBe(SIGNER_PERMS.join(','));
    expect(perms(1)).toBe(SIGNER_PERMS.join(','));
    expect(perms(2)).toBe('sign_event:4465');
    expect(CHILD_SIGNER_PERMS).toEqual(['sign_event:4465']);
    expect([a.signer.scope, b.signer.scope, c.signer.scope]).toEqual(['identity', 'identity', 'child']);
  });

  it('there is no way to pair without perms or with a wider list', async () => {
    lib.createBunkerSignerFromNostrConnect.mockResolvedValue(fakeInner());
    const base = { client: deviceKey(), relays, origin: 'https://x.example', onUri: () => {} };
    // A caller that bypasses the types still cannot reach an empty or bare-sign_event list.
    await expect(pairSigner({ ...base, scope: 'bogus' as never })).rejects.toThrow(/unknown signer scope/);
    const extra = { ...base, perms: [] } as unknown as Parameters<typeof pairSigner>[0];
    const uris: string[] = [];
    await pairSigner({ ...extra, onUri: (u) => uris.push(u) });
    expect(new URL(uris[0]!).searchParams.get('perms')).toBe(SIGNER_PERMS.join(','));
  });

  it('the perm lists are frozen and cannot be widened', () => {
    expect(Object.isFrozen(SIGNER_PERMS)).toBe(true);
    expect(Object.isFrozen(CHILD_SIGNER_PERMS)).toBe(true);
    expect(() => (SIGNER_PERMS as string[]).push('sign_event')).toThrow(TypeError);
    expect(() => ((CHILD_SIGNER_PERMS as string[])[0] = 'sign_event')).toThrow(TypeError);
    expect(SIGNER_PERMS).toEqual(['sign_event:4461', 'sign_event:4464', 'sign_event:4469', 'nip44_encrypt', 'nip44_decrypt']);
  });

  it('uses a fresh secret for every pairing', async () => {
    lib.createBunkerSignerFromNostrConnect.mockResolvedValue(fakeInner());
    const uris: string[] = [];
    await pairSigner({ client: deviceKey(), relays, origin: 'https://x.example', onUri: (u) => uris.push(u) });
    await pairSigner({ client: deviceKey(), relays, origin: 'https://x.example', onUri: (u) => uris.push(u) });
    expect(new URL(uris[0]!).searchParams.get('secret')).not.toBe(new URL(uris[1]!).searchParams.get('secret'));
  });

  it('hands the library a copy of the device key and never the caller\'s array', async () => {
    lib.createBunkerSignerFromNostrConnect.mockResolvedValue(fakeInner());
    const device = deviceKey();
    await pairSigner({ client: device, relays, origin: 'https://x.example', onUri: () => {} });
    const given = lib.createBunkerSignerFromNostrConnect.mock.calls[0]![0].clientSecretKey as Uint8Array;
    expect(given).not.toBe(device.secretKey);
    expect(given.buffer).not.toBe(device.secretKey.buffer);
    expect(given).toEqual(device.secretKey);
  });

  it('a failed onUri stops the pairing without calling the library', async () => {
    const e = await settle(pairSigner({ client: deviceKey(), relays, origin: 'https://x.example', onUri: () => { throw new Error('boom'); } }));
    expect(e?.name).toBe('SignerRejected');
    expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
  });
});

describe('reconnect and the pasted bunker', () => {
  it('reconnect passes the stored URI without its pairing secret, a copy of the key and the timeout; no appName or appUrl', async () => {
    const device = deviceKey();
    await connected(fakeInner(), device);
    const given = lib.createBunkerSigner.mock.calls[0]![0];
    expect(Object.keys(given).sort()).toEqual(['clientSecretKey', 'requestTimeoutMs', 'timeoutMs', 'uri']);
    expect(given).not.toHaveProperty('appName');
    expect(given).not.toHaveProperty('appUrl');
    expect(given.requestTimeoutMs).toBe(SIGNER_TIMEOUT_MS);
    expect(given.uri).toBe(`bunker://${SIGNER_PUB}?relay=wss%3A%2F%2Fnos.lol`);
    expect(given.clientSecretKey).not.toBe(device.secretKey);
    expect(given.clientSecretKey).toEqual(device.secretKey);
    expect(given.timeoutMs).toBe(SIGNER_TIMEOUT_MS);
  });

  it('reconnect clamps timeoutMs to the 5-minute cap and passes a shorter one through', async () => {
    lib.createBunkerSigner.mockResolvedValue(fakeInner());
    await reconnectSigner({ client: deviceKey(), bunkerUri: BUNKER, timeoutMs: 10 * 60_000 });
    await reconnectSigner({ client: deviceKey(), bunkerUri: BUNKER, timeoutMs: 8_000 });
    expect(lib.createBunkerSigner.mock.calls.map((c) => c[0].timeoutMs)).toEqual([SIGNER_TIMEOUT_MS, 8_000]);
  });

  it('pairBunker sends no perms, appName or appUrl, and bounds the handshake at 5 minutes, and returns the bunker URI', async () => {
    const device = deviceKey();
    lib.createBunkerSigner.mockResolvedValue(fakeInner());
    const { signer, bunkerUri } = await pairBunker({ client: device, bunkerUri: BUNKER });
    const given = lib.createBunkerSigner.mock.calls[0]![0];
    expect(Object.keys(given).sort()).toEqual(['clientSecretKey', 'requestTimeoutMs', 'timeoutMs', 'uri']);
    expect(given.requestTimeoutMs).toBe(SIGNER_TIMEOUT_MS);
    expect(given.timeoutMs).toBe(SIGNER_TIMEOUT_MS);
    expect(given.clientSecretKey).not.toBe(device.secretKey);
    expect(bunkerUri).toBe(BUNKER);
    expect(signer.pubkey).toBe(SIGNER_PUB);
    expect(lib.createBunkerSignerFromNostrConnect).not.toHaveBeenCalled();
  });
});

// A reconnect never resends the one-time pairing secret (01 §2). A Heartwood hand-off stores its own slot secret, so a reconnect that replays the pairing one is answered `unauthorised`.
describe('a reconnect does not resend the pairing secret', () => {
  const RELAYS = 'relay=wss%3A%2F%2Frelay.primal.net&relay=wss%3A%2F%2Frelay.damus.io';
  const stored = `bunker://${SIGNER_PUB}?${RELAYS}&secret=pairing-secret`;
  const sent = () => lib.createBunkerSigner.mock.calls[0]![0].uri as string;

  it('reconnectSigner hands createBunkerSigner the stored link without `secret`, with the same relays and signer key', async () => {
    lib.createBunkerSigner.mockResolvedValue(fakeInner());
    await reconnectSigner({ client: deviceKey(), bunkerUri: stored });
    expect(sent()).not.toContain('secret');
    expect(sent()).toBe(`bunker://${SIGNER_PUB}?${RELAYS}`);
  });

  it('strips the secret wherever it sits in the link, and leaves a link without one alone', async () => {
    lib.createBunkerSigner.mockResolvedValue(fakeInner());
    for (const link of [`bunker://${SIGNER_PUB}?secret=x&${RELAYS}`, `bunker://${SIGNER_PUB}?relay=wss%3A%2F%2Frelay.primal.net&secret=x&relay=wss%3A%2F%2Frelay.damus.io`, `bunker://${SIGNER_PUB}?secret=&${RELAYS}`]) {
      lib.createBunkerSigner.mockClear();
      await reconnectSigner({ client: deviceKey(), bunkerUri: link });
      expect(sent()).not.toContain('secret');
      expect(new URL(sent()).searchParams.getAll('relay')).toEqual(['wss://relay.primal.net', 'wss://relay.damus.io']);
      expect(sent().startsWith(`bunker://${SIGNER_PUB}?`)).toBe(true);
    }
    lib.createBunkerSigner.mockClear();
    await reconnectSigner({ client: deviceKey(), bunkerUri: `bunker://${SIGNER_PUB}?${RELAYS}` });
    expect(sent()).toBe(`bunker://${SIGNER_PUB}?${RELAYS}`);
  });

  it('pin: pairBunker (a pasted link\'s first connect) still sends the secret, and returns the link as given', async () => {
    lib.createBunkerSigner.mockResolvedValue(fakeInner());
    const { bunkerUri } = await pairBunker({ client: deviceKey(), bunkerUri: stored });
    expect(sent()).toBe(stored);
    expect(bunkerUri).toBe(BUNKER); // what the library says it connected with, handed back untouched
  });

  it('pin: the nostrconnect pairing link carries its secret', async () => {
    lib.createBunkerSignerFromNostrConnect.mockResolvedValue(fakeInner());
    const onUri = vi.fn();
    await pairSigner({ client: deviceKey(), relays: ['wss://relay.primal.net'], origin: 'https://fathom.example', onUri });
    expect(new URL(onUri.mock.calls[0]![0]).searchParams.get('secret')).toMatch(/\S+/);
    expect(lib.createBunkerSignerFromNostrConnect.mock.calls[0]![0].uri).toBe(onUri.mock.calls[0]![0]);
  });
});

describe('the device key', () => {
  it('is never zeroed or mutated: not on success, close, failure or timeout', async () => {
    vi.useFakeTimers();
    const device = deviceKey();
    const before = device.secretKey.slice();
    const { signer } = await connected(fakeInner(), device);
    await signer.close();
    lib.createBunkerSigner.mockRejectedValue(new Error('unauthorized'));
    await settle(reconnectSigner({ client: device, bunkerUri: BUNKER }));
    lib.createBunkerSigner.mockImplementation(never);
    const hung = settle(reconnectSigner({ client: device, bunkerUri: BUNKER }));
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    await hung;
    expect(device.secretKey).toEqual(before);
  });

  it('the adapter\'s copy is live while open and zeroed on close()', async () => {
    const { signer, inner, device } = await connected();
    const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
    expect(copy.some((b) => b !== 0)).toBe(true);
    await signer.close();
    expect(copy.every((b) => b === 0)).toBe(true);
    expect(inner.close).toHaveBeenCalledOnce();
    expect(device.secretKey.some((b) => b !== 0)).toBe(true);
  });

  it('the copy is zeroed even when the library\'s close fails', async () => {
    const { signer } = await connected(fakeInner({ close: async () => Promise.reject(new Error('bunker-closed')) }));
    const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
    await expect(signer.close()).rejects.toThrow();
    expect(copy.every((b) => b === 0)).toBe(true);
  });

  it('a timed-out pasted-bunker handshake leaves no half-open client holding the copy', async () => {
    vi.useFakeTimers();
    let copy: Uint8Array | undefined;
    // Stands in for the library: it closes its own client and rejects when `timeoutMs` expires (raceBunkerHandshake).
    lib.createBunkerSigner.mockImplementation((i: { clientSecretKey: Uint8Array; timeoutMs?: number }) => {
      copy = i.clientSecretKey;
      return new Promise((_, reject) => setTimeout(() => reject(new Error('bunker-connect-timeout')), i.timeoutMs));
    });
    const result = settle(pairBunker({ client: deviceKey(), bunkerUri: BUNKER }));
    await vi.advanceTimersByTimeAsync(SIGNER_TIMEOUT_MS);
    expect((await result)?.name).toBe('TimeoutError');
    expect(lib.createBunkerSigner.mock.calls[0]![0].timeoutMs).toBe(SIGNER_TIMEOUT_MS);
    expect(copy?.every((b) => b === 0)).toBe(true);
  });

  it('a failed connection zeroes the copy it made', async () => {
    lib.createBunkerSigner.mockRejectedValue(new Error('invalid-bunker-uri'));
    await settle(reconnectSigner({ client: deviceKey(), bunkerUri: 'nope' }));
    await Promise.resolve();
    const copy = lib.createBunkerSigner.mock.calls[0]![0].clientSecretKey as Uint8Array;
    expect(copy.every((b) => b === 0)).toBe(true);
  });

  it('close() is idempotent and a closed signer is SignerUnavailable without reaching the library', async () => {
    const { signer, inner } = await connected();
    await signer.close();
    await signer.close();
    expect(inner.close).toHaveBeenCalledOnce();
    expect((await settle(signer.signEvent(TEMPLATE)))?.name).toBe('SignerUnavailable');
    expect(inner.signEvent).not.toHaveBeenCalled();
  });
});

describe('requests', () => {
  it('signEvent, nip44 and ping reach the library with their arguments', async () => {
    const { signer, inner } = await connected();
    const signed = await signer.signEvent(TEMPLATE);
    expect(inner.signEvent).toHaveBeenCalledWith(TEMPLATE);
    expect(signed.pubkey).toBe(SIGNER_PUB);
    expect(await signer.nip44.encrypt(PEER, 'hello')).toBe('ct:hello');
    expect(inner.nip44.encrypt).toHaveBeenCalledWith(PEER, 'hello');
    expect(await signer.nip44.decrypt(PEER, 'ct:hello')).toBe('hello');
    await ping(signer);
    expect(inner.nip46.ping).toHaveBeenCalledOnce();
  });

  it('a library function that throws synchronously is still a named error', async () => {
    const { signer, inner } = await connected();
    inner.signEvent.mockImplementation(() => { throw new Error('unauthorized'); });
    expect((await settle(signer.signEvent(TEMPLATE)))?.name).toBe('SignerRejected');
  });
});

describe('checkAllowAlways (plan decision 9)', () => {
  it('does one NIP-44 encrypt then decrypt to the person\'s own key', async () => {
    const { signer, inner } = await connected();
    await checkAllowAlways(signer);
    expect(inner.nip44.encrypt).toHaveBeenCalledOnce();
    expect(inner.nip44.encrypt.mock.calls[0]![0]).toBe(SIGNER_PUB);
    expect(inner.nip44.decrypt).toHaveBeenCalledOnce();
    expect(inner.nip44.decrypt.mock.calls[0]![0]).toBe(SIGNER_PUB);
    expect(inner.signEvent).not.toHaveBeenCalled();
  });

  it('a signer without "Allow always" refuses: SignerRejected, and decrypt is never tried', async () => {
    const { signer, inner } = await connected(fakeInner({ encrypt: async () => Promise.reject(new Error('not connected')) }));
    expect((await settle(checkAllowAlways(signer)))?.name).toBe('SignerRejected');
    expect(inner.nip44.decrypt).not.toHaveBeenCalled();
  });

  it('an unreachable signer keeps its own name rather than looking like a refusal', async () => {
    const { signer } = await connected(fakeInner({ encrypt: async () => Promise.reject(new Error('nip46-nip44_encrypt-publish-failed')) }));
    expect((await settle(checkAllowAlways(signer)))?.name).toBe('SignerUnavailable');
  });

  it('is refused for a child-scope session: NIP-44 is outside its ceiling, so asking would blame "Allow always" wrongly', async () => {
    lib.createBunkerSigner.mockResolvedValue(fakeInner());
    const child = await reconnectSigner({ client: deviceKey(), bunkerUri: BUNKER, scope: 'child' });
    expect(child.scope).toBe('child');
    await expect(checkAllowAlways(child)).rejects.toThrow(/identity sessions/);
  });

  it('a decrypt that returns different text is SignerRejected', async () => {
    const { signer } = await connected(fakeInner({ decrypt: async () => 'something else' }));
    expect((await settle(checkAllowAlways(signer)))?.name).toBe('SignerRejected');
  });
});

describe('rendezvous relays are data (plan decision 9)', () => {
  it('signer-relays.json is a non-empty list of websocket URLs', () => {
    expect(relays).toEqual(['wss://relay.primal.net', 'wss://relay.damus.io']);
    for (const r of relays) expect(r).toMatch(/^wss:\/\//);
  });

  it('no relay URL is written into the adapter source', () => {
    const src = readFileSync(new URL('./signer.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/wss?:\/\/\w/);
  });
});
