import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { useWebSocketImplementation } from 'nostr-tools/pool';
import { ControlledSignetSocket as Socket } from '../../../../test/fixtures/signet-sdk-transport';
import { newClientKey } from '../../core/events/fact-event';
import { insecureSeededRng } from '../../core/ports';

// Real installed ordinary SDK/pool with ONLY its public WebSocket seam replaced.
const sdk = vi.hoisted(() => ({ keys: [] as Uint8Array[] }));
vi.mock('signet-login', async original => {
  const actual = await original<typeof import('signet-login')>();
  return { ...actual, createBunkerSigner: (args: Parameters<typeof actual.createBunkerSigner>[0]) => {
    sdk.keys.push(args.clientSecretKey!); return actual.createBunkerSigner(args);
  } };
});
import { reconnectSigner, retireOrdinarySignerConnections } from './signer';
const remoteSecret = new Uint8Array(32).fill(0x22), identitySecret = new Uint8Array(32).fill(0x33);
const uri = 'bunker://' + getPublicKey(remoteSecret) + '?relay=' + encodeURIComponent('wss://nos.lol');
const originalSocket = globalThis.WebSocket;
beforeEach(() => {
  sdk.keys = []; Socket.configure(remoteSecret, identitySecret); Socket.observe = null; Socket.observerErrors = [];
  Socket.all = []; Socket.requests = []; Socket.discardedFrames = []; Socket.holdConnect = false; Socket.releaseConnect = null;
  Socket.holdSwitch = false; Socket.releaseSwitch = null; Socket.acknowledge = true;
  vi.stubGlobal('WebSocket', class { constructor() { throw Error('unexpected real WebSocket construction'); } });
  useWebSocketImplementation(Socket as unknown as typeof WebSocket);
});
afterEach(async () => {
  Socket.releaseConnect?.(); Socket.releaseSwitch?.(); await retireOrdinarySignerConnections();
  for (const socket of Socket.all) socket.close(); useWebSocketImplementation(originalSocket);
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});
const device = () => newClientKey(insecureSeededRng('ordinary-real-sdk-retirement'));
it('ordinary private retirement closes the actual SDK without later publication/reconnect after withheld ACKs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }); Socket.acknowledge = false;
  const key = device(), original = key.secretKey.slice(), signer = await reconnectSigner({ client: key, bunkerUri: uri });
  expect(signer.pubkey).toBe(getPublicKey(identitySecret)); expect(sdk.keys[0]).toEqual(original);
  await retireOrdinarySignerConnections(); expect(sdk.keys[0]).toEqual(new Uint8Array(32)); expect(key.secretKey).toEqual(original);
  const requests = Socket.requests.length, sockets = Socket.all.length; await vi.advanceTimersByTimeAsync(21_000);
  expect(Socket.requests).toHaveLength(requests); expect(Socket.all).toHaveLength(sockets); expect(Socket.discardedFrames).not.toContain('EVENT');
  expect(Socket.all.every(socket => socket.readyState === 3)).toBe(true); expect(Socket.observerErrors).toEqual([]);
});
it('ordinary private retirement keeps the actual SDK handshake/key until its late result closes', async () => {
  Socket.holdConnect = true; let done = false;
  const attempt = reconnectSigner({ client: device(), bunkerUri: uri }).then(value => ({ value }), error => ({ error }));
  await vi.waitFor(() => expect(Socket.releaseConnect).toBeTypeOf('function'));
  const retired = retireOrdinarySignerConnections().then(() => { done = true; });
  expect(await attempt).toMatchObject({ error: { name: 'AbortError' } }); expect(done).toBe(false); expect(sdk.keys[0]?.some(Boolean)).toBe(true);
  Socket.releaseConnect!(); await retired;
  expect(sdk.keys[0]).toEqual(new Uint8Array(32)); expect(Socket.all.every(socket => socket.readyState === 3)).toBe(true); expect(Socket.observerErrors).toEqual([]);
});
