import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { useWebSocketImplementation } from 'nostr-tools/pool';
import { ControlledSignetSocket as ControlledSocket } from '../../../../test/fixtures/signet-sdk-transport';
import { newClientKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';

// Execute the installed SDK, its actual RobustBunkerClient and nostr-tools pool.
// Only the public WebSocket transport seam is controlled. No relay/network opens.
const sdk = vi.hoisted(() => ({ key: null as Uint8Array | null, calls: 0 }));
vi.mock('signet-login', async original => {
  const actual = await original<typeof import('signet-login')>();
  return { ...actual, createBunkerSigner: (args: Parameters<typeof actual.createBunkerSigner>[0]) => {
    sdk.key = args.clientSecretKey!; sdk.calls++; return actual.createBunkerSigner(args);
  } };
});
import { reconnectDeviceSetupSigner } from './device-setup-signer';

const remoteSecret = new Uint8Array(32).fill(0x22), identitySecret = new Uint8Array(32).fill(0x33);
const remote = getPublicKey(remoteSecret), person = getPublicKey(identitySecret);
const uri = 'bunker://' + remote + '?relay=' + encodeURIComponent('wss://nos.lol');
const originalWebSocket = globalThis.WebSocket;
const closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  sdk.key = null; sdk.calls = 0; ControlledSocket.configure(remoteSecret, identitySecret); ControlledSocket.observe = null; ControlledSocket.observerErrors = []; ControlledSocket.all = []; ControlledSocket.requests = [];
  ControlledSocket.holdConnect = false; ControlledSocket.acknowledge = true; ControlledSocket.releaseConnect = null; ControlledSocket.discardedFrames = [];
  ControlledSocket.holdSwitch = false; ControlledSocket.releaseSwitch = null;
  // Fail closed if any dependency bypasses the documented pool injection seam.
  vi.stubGlobal('WebSocket', class { constructor() { throw Error('unexpected real WebSocket construction'); } });
  useWebSocketImplementation(ControlledSocket as unknown as typeof WebSocket);
});
afterEach(async () => {
  ControlledSocket.releaseConnect?.();
  ControlledSocket.releaseSwitch?.();
  for (const close of closers.splice(0).reverse()) { try { await close(); } catch { /* tested first causes */ } }
  for (const socket of ControlledSocket.all) socket.close();
  useWebSocketImplementation(originalWebSocket);
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});
const device = () => newClientKey(insecureSeededRng('actual-sdk-retirement'));

it('runs actual SDK handshake, identity crypto and close through only the controlled public socket seam', async () => {
  const key = device(), original = key.secretKey.slice();
  const signer = await reconnectDeviceSetupSigner({ client: key, bunkerUri: uri }); closers.push(() => signer.close());
  expect(sdk.calls).toBe(1); expect(signer.pubkey).toBe(person); expect(ControlledSocket.all.length).toBeGreaterThan(0);
  expect(sdk.key).not.toBe(key.secretKey); expect(sdk.key).toEqual(original);
  const sealed = await signer.nip44.encrypt(person, 'actual identity proof');
  expect(await signer.nip44.decrypt(person, sealed)).toBe('actual identity proof');
  const signed = await signer.signEvent({ kind: 4461, created_at: 1, tags: [], content: 'phase proof' });
  expect(signed.pubkey).toBe(person); expect(verifyEvent(signed)).toBe(true);
  await signer.close(); expect(sdk.key).toEqual(new Uint8Array(32)); expect(key.secretKey).toEqual(original);
  expect(ControlledSocket.all.every(socket => socket.readyState === 3)).toBe(true);
  expect(ControlledSocket.requests.map(request => request.method)).toEqual(['connect', 'get_public_key', 'switch_relays', 'nip44_encrypt', 'nip44_decrypt', 'sign_event']);
});

it('retains the actual SDK handshake and key until its late result is closed after cancellation', async () => {
  ControlledSocket.holdConnect = true;
  const key = device(), abort = new AbortController(); let settled = false;
  const outcome = reconnectDeviceSetupSigner({ client: key, bunkerUri: uri, signal: abort.signal })
    .then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
  await vi.waitFor(() => expect(ControlledSocket.releaseConnect).toBeTypeOf('function'));
  abort.abort(); await new Promise(resolve => setTimeout(resolve, 0));
  expect(settled).toBe(false); expect(sdk.key?.some(Boolean)).toBe(true);
  ControlledSocket.releaseConnect!();
  expect(await outcome).toMatchObject({ error: { name: 'AbortError' } });
  expect(sdk.key).toEqual(new Uint8Array(32)); expect(ControlledSocket.all.every(socket => socket.readyState === 3)).toBe(true);
});

it('actual SDK close suppresses later sends/reconnects when publication acknowledgments were withheld', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  ControlledSocket.acknowledge = false;
  const signer = await reconnectDeviceSetupSigner({ client: device(), bunkerUri: uri }); closers.push(() => signer.close());
  await signer.close(); const requests = ControlledSocket.requests.length, sockets = ControlledSocket.all.length;
  expect(sdk.key).toEqual(new Uint8Array(32));
  await vi.advanceTimersByTimeAsync(21_000);
  expect(ControlledSocket.requests).toHaveLength(requests); expect(ControlledSocket.all).toHaveLength(sockets);
  expect(ControlledSocket.discardedFrames).not.toContain('EVENT');
  expect(ControlledSocket.all.every(socket => socket.readyState === 3)).toBe(true);
});

it('actual SDK close retires an advisory request that outlived its one-second factory race', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  ControlledSocket.holdSwitch = true;
  const connecting = reconnectDeviceSetupSigner({ client: device(), bunkerUri: uri });
  await vi.waitFor(() => expect(ControlledSocket.releaseSwitch).toBeTypeOf('function'));
  await vi.advanceTimersByTimeAsync(1000);
  const signer = await connecting; closers.push(() => signer.close());
  expect(sdk.key?.some(Boolean)).toBe(true);
  await signer.close(); const requests = ControlledSocket.requests.length, sockets = ControlledSocket.all.length;
  ControlledSocket.releaseSwitch!(); await vi.advanceTimersByTimeAsync(21_000);
  expect(sdk.key).toEqual(new Uint8Array(32)); expect(ControlledSocket.requests).toHaveLength(requests); expect(ControlledSocket.all).toHaveLength(sockets);
  expect(ControlledSocket.discardedFrames).not.toContain('EVENT');
  expect(ControlledSocket.all.every(socket => socket.readyState === 3)).toBe(true);
});
