import { expect, it, vi } from 'vitest';
import { nostrConnectionFactory } from './nostr-connection';

class FakeSocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; });
  open() { this.readyState = 1; const event = new Event('open'); this.dispatchEvent(event); this.onopen?.(event); }
  message(data: unknown) { this.onmessage?.({ data } as MessageEvent<unknown>); }
}

it('owns exact native send, raw dispatch, disabled idle behavior, and pending-close listener cleanup', async () => {
  const socket = new FakeSocket(), receive = vi.fn(), closed = vi.fn(), factory = vi.fn(() => socket as unknown as WebSocket);
  const endpoint = 'wss://relay.example//a/?b=2&a=1';
  const connection = nostrConnectionFactory(factory)(endpoint, { receive, closed });
  const connecting = connection.connect();
  expect(factory).toHaveBeenCalledExactlyOnceWith(endpoint);
  socket.open(); await connecting;
  socket.message('["OK","raw",true,""]');
  expect(receive).toHaveBeenCalledExactlyOnceWith('["OK","raw",true,""]');
  connection.sendWire('exact bytes');
  expect(socket.send).toHaveBeenCalledExactlyOnceWith('exact bytes');
  connection.close(); connection.close();
  expect(socket.onmessage).toBeNull();
  expect(socket.onopen).toBeNull();
  expect(socket.onerror).toBeNull();
  expect(socket.onclose).toBeNull();
  expect(() => connection.sendWire('late')).toThrow();
  expect(socket.send).toHaveBeenCalledTimes(1);
  expect(closed).not.toHaveBeenCalled();
});

it('closing before delayed handshake removes native callbacks and prevents a late send', async () => {
  const socket = new FakeSocket();
  const connection = nostrConnectionFactory(() => socket as unknown as WebSocket)('wss://relay.example/', { receive: vi.fn(), closed: vi.fn() });
  void connection.connect().catch(() => {});
  connection.close(); socket.open();
  expect(socket.onopen).toBeNull();
  expect(socket.onmessage).toBeNull();
  expect(socket.readyState).toBe(3);
  expect(socket.close).toHaveBeenCalledTimes(2);
  expect(() => connection.sendWire('forbidden')).toThrow();
  expect(socket.send).not.toHaveBeenCalled();
});

it('an unexpected native close is reported and cleanup detaches raw message callback', async () => {
  const socket = new FakeSocket(), closed = vi.fn();
  const connection = nostrConnectionFactory(() => socket as unknown as WebSocket)('wss://relay.example/', { receive: vi.fn(), closed });
  const opening = connection.connect(); socket.open(); await opening;
  socket.readyState = 3;
  socket.onclose?.({ message: 'gone' } as unknown as CloseEvent);
  expect(closed).toHaveBeenCalledOnce();
  connection.close();
  expect(socket.onmessage).toBeNull();
});

it('rejects native queue saturation synchronously before exact send', async () => {
  const socket = new FakeSocket();
  const connection = nostrConnectionFactory(() => socket as unknown as WebSocket, 8)('wss://relay.example/', { receive: vi.fn(), closed: vi.fn() });
  const opening = connection.connect(); socket.open(); await opening;
  socket.bufferedAmount = 9;
  expect(() => connection.sendWire('no')).toThrow();
  expect(socket.send).not.toHaveBeenCalled(); connection.close();
});

class DelayedCloseSocket extends FakeSocket {
  override close = vi.fn(() => { this.readyState = 2; });
  finishClose() { this.readyState = 3; const event = new Event('close'); this.dispatchEvent(event); this.onclose?.(event as CloseEvent); }
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
it('does not retire a native CLOSING socket until its close event, even after raw handshake abort settles', async () => {
  const socket = new DelayedCloseSocket(), connection = nostrConnectionFactory(() => socket as unknown as WebSocket)('wss://relay.example', { receive: vi.fn(), closed: vi.fn() });
  const opened = connection.connect(); socket.open(); await opened; let retired = false; void connection.retired.then(() => { retired = true; });
  connection.close(); await flush(); expect(socket.readyState).toBe(2); expect(retired).toBe(false);
  socket.finishClose(); await connection.retired; expect(retired).toBe(true);
});
it('observes cancelled raw handshake but retains native ownership through a late open and terminal close', async () => {
  const socket = new DelayedCloseSocket(), receive = vi.fn(), closed = vi.fn();
  const connection = nostrConnectionFactory(() => socket as unknown as WebSocket)('wss://relay.example', { receive, closed });
  const opening = connection.connect(); let rejected = false; void opening.catch(() => { rejected = true; });
  let retired = false; void connection.retired.then(() => { retired = true; }); connection.close(); await flush(); expect(rejected).toBe(true); expect(retired).toBe(false);
  socket.open(); socket.message('late'); expect(socket.close).toHaveBeenCalledTimes(2); expect(receive).not.toHaveBeenCalled(); expect(closed).not.toHaveBeenCalled();
  socket.finishClose(); await connection.retired;
});
it('does not treat a native error or close throw as physical retirement', async () => {
  const socket = new DelayedCloseSocket(), connection = nostrConnectionFactory(() => socket as unknown as WebSocket)('wss://relay.example', { receive: vi.fn(), closed: vi.fn() });
  const opening = connection.connect(); void opening.catch(() => {}); let retired = false; void connection.retired.then(() => { retired = true; });
  socket.onerror?.(new Event('error')); await flush(); expect(retired).toBe(false); socket.finishClose(); await connection.retired;
  const bad = new DelayedCloseSocket(), broken = nostrConnectionFactory(() => bad as unknown as WebSocket)('wss://relay.example', { receive: vi.fn(), closed: vi.fn() });
  const pending = broken.connect(); void pending.catch(() => {}); bad.close.mockImplementation(() => { throw new Error('close failed'); });
  expect(() => broken.close()).toThrow(); let badRetired = false; void broken.retired.then(() => { badRetired = true; }); await flush(); expect(badRetired).toBe(false);
});
it('can retire without constructing any native socket', async () => {
  const factory = vi.fn(() => new DelayedCloseSocket() as unknown as WebSocket), connection = nostrConnectionFactory(factory)('wss://relay.example', { receive: vi.fn(), closed: vi.fn() });
  connection.close(); await connection.retired; expect(factory).not.toHaveBeenCalled(); await expect(connection.connect()).rejects.toThrow();
});

it('owns and closes a native socket even when listener setup partially throws', async () => {
  const socket = new DelayedCloseSocket(), original = socket.addEventListener.bind(socket); let registrations = 0;
  socket.addEventListener = ((...args: Parameters<EventTarget['addEventListener']>) => { if (++registrations === 2) throw new Error('listener setup failed'); original(...args); }) as EventTarget['addEventListener'];
  const connection = nostrConnectionFactory(() => socket as unknown as WebSocket)('wss://relay.example', { receive: vi.fn(), closed: vi.fn() });
  await expect(connection.connect()).rejects.toBeDefined(); expect(socket.close).toHaveBeenCalledTimes(1); connection.close();
  let retired = false; void connection.retired.then(() => { retired = true; }); await flush(); expect(retired).toBe(false);
  socket.finishClose(); await flush(); expect(retired).toBe(false); // partial cleanup remains unproved; host must retire the worker
});
