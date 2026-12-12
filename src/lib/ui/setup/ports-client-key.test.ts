import { describe, expect, it, vi } from 'vitest';
import { fakeSigner, fakeClock } from '../../../../test/fake-signer';
import { sessionKeys } from '../../../../test/fakes/runtime-fakes';
import { newDeviceKey } from '../../core/events/fact-event';
import { insecureSeededRng, type KeyStore, memoryKeyStore } from '../../core/ports';
import { memoryDeviceDb } from '../../app/device-db-memory';
import { shortNpub } from '../../app/first-run';
import { readSignerConnection } from '../../app/key-names';
import { type SetupPortsDeps, setupPorts } from './ports';
import type { SignerFactory } from './signers';

// Spec 01 §2: both ways of signing in, the QR and the pasted bunker link, use the signing session key as the client key, and the screen names that key. Recording ports, not a wire: signer-wire.spec.ts reads the wire.
const BUNKER = 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Frelay.primal.net';

for (const mode of [{ kind: 'qr' as const }, { kind: 'bunker' as const, uri: BUNKER }]) describe(`signing in by ${mode.kind}`, () => {
  it('the client key is the stored session key, not the device key', async () => {
    const clock = fakeClock(1_700_000_000_000), person = newDeviceKey(insecureSeededRng('person'));
    const signer = fakeSigner({ key: person, clock }), clients: string[] = [];
    const paired = { signer, bunkerUri: BUNKER };
    const factory: SignerFactory = {
      pair: async ({ client, onUri }) => { clients.push(client.pubkey); onUri(`nostrconnect://${client.pubkey}`); return paired; },
      pairBunker: async ({ client }) => { clients.push(client.pubkey); return paired; },
      reconnect: async () => signer,
      checkAllowAlways: async () => {},
    };
    const db = memoryDeviceDb(), stores = new Map<string, KeyStore>();
    const keyStoreFor = (id: string) => { const inner = stores.get(id) ?? memoryKeyStore(); stores.set(id, inner); return sessionKeys(inner); };
    const onChecking = vi.fn();
    const ports = setupPorts({ db, rng: insecureSeededRng('ports-client-key'), clock, keyStoreFor, deleteStore: async () => {}, origin: 'https://fathom.test', userAgent: 'test', loadSigners: async () => factory } as unknown as SetupPortsDeps);
    const result = await ports.signIn(mode, { onUri: vi.fn(), onChecking });
    if (!result.ok) throw new Error(result.reason);
    expect(clients).toHaveLength(1);
    expect(clients[0]).not.toBe(result.profile.device);
    expect(onChecking).toHaveBeenCalledWith({ clientPubkey: clients[0], shortNpub: shortNpub(clients[0]!) });
    expect(await readSignerConnection(stores.get(result.profile.id)!)).toMatchObject({ kind: 'connected', bunkerUri: BUNKER, client: { pubkey: clients[0] } });
  });
});

describe('signing in through the Android signer (spec 01 §2, M5 task 5; a fake factory, no plugin)', () => {
  const build = () => {
    const clock = fakeClock(1_700_000_000_000), person = newDeviceKey(insecureSeededRng('person'));
    const signer = fakeSigner({ key: person, clock });
    const pair = vi.fn(), pairBunker = vi.fn(), checkAllowAlways = vi.fn(async () => {});
    const nip55 = { status: vi.fn(async () => 'ok' as const), pair: vi.fn(async () => ({ signer })), connect: vi.fn(async () => signer) };
    const factory: SignerFactory = { pair, pairBunker, reconnect: vi.fn(), checkAllowAlways, nip55 };
    const db = memoryDeviceDb(), stores = new Map<string, KeyStore>();
    const keyStoreFor = (id: string) => { const inner = stores.get(id) ?? memoryKeyStore(); stores.set(id, inner); return sessionKeys(inner); };
    const deps = { db, rng: insecureSeededRng('ports-nip55'), clock, keyStoreFor, deleteStore: async () => {}, origin: 'https://fathom.test', userAgent: 'test' };
    return { signer, factory, nip55, pair, pairBunker, checkAllowAlways, stores, deps };
  };

  it('stores the link and no session key, pairs nothing over NIP-46, and says it is checking with no connection to name', async () => {
    const b = build(), onChecking = vi.fn(), onCheckingSilently = vi.fn();
    const ports = setupPorts({ ...b.deps, loadSigners: async () => b.factory } as unknown as SetupPortsDeps);
    const confirmPerson = vi.fn(async () => true);
    const result = await ports.signIn({ kind: 'nip55' }, { onUri: vi.fn(), onChecking, onCheckingSilently, confirmPerson });
    if (!result.ok) throw new Error(result.reason);
    expect(confirmPerson).toHaveBeenCalledWith(b.signer.pubkey);
    expect(b.pair).not.toHaveBeenCalled();
    expect(b.pairBunker).not.toHaveBeenCalled();
    expect(onChecking).not.toHaveBeenCalled();
    expect(onCheckingSilently).toHaveBeenCalledOnce();
    expect(b.checkAllowAlways).toHaveBeenCalledOnce();
    const ks = b.stores.get(result.profile.id)!;
    expect(await readSignerConnection(ks)).toEqual({ kind: 'nip55', person: b.signer.pubkey });
    expect(await ks.get('session')).toBeNull();
  });

  it('a no to "Is this you?" keeps nothing, and a screen with no way to ask never signs in (R7-02)', async () => {
    const b = build();
    const ports = setupPorts({ ...b.deps, loadSigners: async () => b.factory } as unknown as SetupPortsDeps);
    expect(await ports.signIn({ kind: 'nip55' }, { onUri: vi.fn(), onChecking: vi.fn(), confirmPerson: async () => false })).toEqual({ ok: false, reason: 'pairing-failed', error: 'AbortError' });
    expect(await ports.signIn({ kind: 'nip55' }, { onUri: vi.fn(), onChecking: vi.fn() })).toEqual({ ok: false, reason: 'pairing-failed', error: 'SignerUnavailable' });
    expect(b.checkAllowAlways).not.toHaveBeenCalled();
    expect(await b.deps.db.profiles()).toEqual([]);
  });

  it('a factory with no Android signer fails as unavailable, keeps nothing, and reads as absent', async () => {
    const b = build(), { nip55: _none, ...plain } = b.factory;
    const ports = setupPorts({ ...b.deps, loadSigners: async () => plain } as unknown as SetupPortsDeps);
    expect(await ports.signIn({ kind: 'nip55' }, { onUri: vi.fn(), onChecking: vi.fn(), confirmPerson: async () => true })).toEqual({ ok: false, reason: 'pairing-failed', error: 'SignerUnavailable' });
    expect(await b.deps.db.profiles()).toEqual([]);
    expect(await ports.nip55Status()).toBe('absent');
  });

  it('says what the phone has, and a factory that will not load is absent: NIP-46 is the fallback', async () => {
    const b = build();
    expect(await setupPorts({ ...b.deps, loadSigners: async () => b.factory } as unknown as SetupPortsDeps).nip55Status()).toBe('ok');
    expect(await setupPorts({ ...b.deps, loadSigners: async () => { throw new Error('no chunk'); } } as unknown as SetupPortsDeps).nip55Status()).toBe('absent');
  });

  it('a QR and a bunker link still pair over NIP-46 on a phone with the Android signer', async () => {
    const b = build(), paired = { signer: b.signer, bunkerUri: BUNKER };
    b.pair.mockImplementation(async ({ onUri }: { onUri(uri: string): void }) => { onUri('nostrconnect://x'); return paired; });
    const ports = setupPorts({ ...b.deps, loadSigners: async () => b.factory } as unknown as SetupPortsDeps);
    const result = await ports.signIn({ kind: 'qr' }, { onUri: vi.fn(), onChecking: vi.fn() });
    if (!result.ok) throw new Error(result.reason);
    expect(b.nip55.pair).not.toHaveBeenCalled();
    expect(await readSignerConnection(b.stores.get(result.profile.id)!)).toMatchObject({ kind: 'connected', bunkerUri: BUNKER });
  });
});
