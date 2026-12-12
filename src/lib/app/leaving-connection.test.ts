import { describe, expect, it, vi } from 'vitest';
import { memoryKeyStore } from '../core/ports';
import { toHex, utf8, clientKeyFromSecret, fromHex } from '../core';
import { npubShort } from '../views/people';
import { DEVICE_KEY_NAME, SESSION_KEY_NAME, SIGNER_KEY_NAME } from './key-names';
import { LOGOUT_MS, leavingConnection, logoutAndClose } from './leaving-connection';
import { SIGNER_RELAYS } from './signer-relays';
import type { SessionSigner } from './runtime-ports';

// Spec 01 §2 (R8): logout on a deliberate Remove or give-up, best effort, on the session key. Never from a trial profile's device key, and a failure never stops a removal.

const URI = 'bunker://' + 'ab'.repeat(32) + '?relay=' + encodeURIComponent(SIGNER_RELAYS[0]!);
const SECRET = '11'.repeat(32), SESSION = clientKeyFromSecret(fromHex(SECRET, 32)).pubkey, DEVICE = 'cc'.repeat(32);
const keys = (values: Record<string, string>) => {
  const ks = memoryKeyStore();
  return { store: Object.assign(ks, { unlockGrace: async () => true }), ready: Promise.all(Object.entries(values).map(([name, value]) => ks.put(name, utf8(value)))) };
};
const signer = (over: Partial<SessionSigner> = {}) => {
  const calls: string[] = [];
  return { calls, signer: { pubkey: 'dd'.repeat(32), logout: async () => { calls.push('logout'); }, close: () => { calls.push('close'); }, ...over } as unknown as SessionSigner };
};

describe('leavingConnection', () => {
  it('a NIP-55 connection names nothing and reconnects nothing: it has no row and no session key (spec 01 §2)', async () => {
    const { store, ready } = keys({ [SIGNER_KEY_NAME]: `nip55:${'dd'.repeat(32)}`, [DEVICE_KEY_NAME]: SECRET, [SESSION_KEY_NAME]: SECRET });
    await ready;
    const reconnect = vi.fn();
    expect(await leavingConnection(store, DEVICE, reconnect)).toBeNull();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('logs out on the session key, closes, and names it', async () => {
    const k = keys({ [SIGNER_KEY_NAME]: URI, [SESSION_KEY_NAME]: SECRET, [DEVICE_KEY_NAME]: toHex(new Uint8Array(32).fill(3)) }); await k.ready;
    const s = signer(), clients: string[] = [];
    const out = await leavingConnection(k.store, DEVICE, async (args) => { clients.push(args.client.pubkey); expect(args.bunkerUri).toBe(URI); return s.signer; });
    expect(clients).toEqual([SESSION]);
    expect(s.calls).toEqual(['logout', 'close']);
    expect(out).toEqual({ clientPubkey: SESSION, shortNpub: npubShort(SESSION) });
  });

  it('a trial profile: names its device key and sends nothing, for no device key on the wire', async () => {
    const k = keys({ [SIGNER_KEY_NAME]: URI }); await k.ready;
    const reconnect = vi.fn();
    expect(await leavingConnection(k.store, DEVICE, reconnect)).toEqual({ clientPubkey: DEVICE, shortNpub: npubShort(DEVICE) });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it('a link outside the build\'s relays: names the session key and opens no socket', async () => {
    const k = keys({ [SIGNER_KEY_NAME]: 'bunker://' + 'ab'.repeat(32) + '?relay=wss%3A%2F%2Fnot-on-the-list.example', [SESSION_KEY_NAME]: SECRET }); await k.ready;
    const reconnect = vi.fn();
    expect(await leavingConnection(k.store, DEVICE, reconnect)).toEqual({ clientPubkey: SESSION, shortNpub: npubShort(SESSION) });
    expect(reconnect).not.toHaveBeenCalled();
  });

  for (const [label, reconnect] of [
    ['the reconnect fails', async () => { throw new Error('no route'); }],
    ['the logout fails', async () => signer({ logout: async () => { throw new Error('refused'); } }).signer],
  ] as const) it(`${label}: the removal goes on, and the row is still named`, async () => {
    const k = keys({ [SIGNER_KEY_NAME]: URI, [SESSION_KEY_NAME]: SECRET }); await k.ready;
    expect(await leavingConnection(k.store, DEVICE, reconnect)).toEqual({ clientPubkey: SESSION, shortNpub: npubShort(SESSION) });
  });

  it('the reconnect is told how long it may take', async () => {
    const k = keys({ [SIGNER_KEY_NAME]: URI, [SESSION_KEY_NAME]: SECRET }); await k.ready;
    const times: number[] = [];
    await leavingConnection(k.store, DEVICE, async (args) => { times.push(args.timeoutMs); return signer().signer; });
    expect(times).toEqual([LOGOUT_MS]);
  });

  it('no port given, as a caller without one: only the name', async () => {
    const k = keys({ [SIGNER_KEY_NAME]: URI, [SESSION_KEY_NAME]: SECRET }); await k.ready;
    expect(await leavingConnection(k.store, DEVICE)).toEqual({ clientPubkey: SESSION, shortNpub: npubShort(SESSION) });
  });

  it('a KeyStore that will not open names nothing and throws nothing', async () => {
    const k = keys({}); await k.ready;
    expect(await leavingConnection(Object.assign(k.store, { unlockGrace: async () => false }), DEVICE)).toBeNull();
  });
});

describe('logoutAndClose, for a live connection being given up', () => {
  it('logs out and closes; a signer with no logout just closes; a failure is swallowed', async () => {
    const s = signer();
    await logoutAndClose(s.signer);
    expect(s.calls).toEqual(['logout', 'close']);
    const closes = vi.fn();
    await logoutAndClose({ pubkey: 'dd'.repeat(32), close: closes } as unknown as SessionSigner);
    expect(closes).toHaveBeenCalledOnce();
    await logoutAndClose(signer({ logout: async () => { throw new Error('x'); }, close: () => { throw new Error('y'); } }).signer);
  });
});
