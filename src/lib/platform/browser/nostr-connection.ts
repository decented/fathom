import { AbstractRelay } from 'nostr-tools/abstract-relay';

/** Native socket shape; constructors are injected so this module has no worker/page globals. */
export interface WireSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(frame: string): void;
  close(): void;
}
export interface RelayConnection {
  connect(): Promise<void>;
  sendWire(frame: string): void;
  close(): void;
  readonly retired: Promise<void>;
}
export interface ConnectionCallbacks { receive(raw: unknown): void; closed(): void }
export type RelayConnectionFactory = (endpoint: string, callbacks: ConnectionCallbacks) => RelayConnection;

/** nostr-tools owns only handshake/close. Never use its publish/auth/send/message parser.
 * In 2.25.2 send() does not await its inner send and normalizeURL changes meaningful
 * path/query bytes. The injected constructor deliberately opens the exact host-validated URL.
 */
export function nostrConnectionFactory(socketFactory: (endpoint: string) => WebSocket,
  maxBufferedBytes = 1_048_576): RelayConnectionFactory {
  return (endpoint, callbacks) => {
    let socket: WebSocket | null = null;
    let closed = false, nativeDone = false, rawPending = 0, constructing = false, cleanupFailed = false;
    let retire!: () => void;
    const retired = new Promise<void>((resolve) => { retire = resolve; });
    const handshake = new AbortController();
    const maybeRetired = (): void => { if (closed && !constructing && rawPending === 0 && (nativeDone || !socket) && !cleanupFailed) retire(); };
    const safe = (fn: () => void): void => { try { fn(); } catch { cleanupFailed = true; } };
    function ExactSocket(): WebSocket {
      if (closed || socket) throw new Error('Connection cannot reopen');
      constructing = true;
      let created: WebSocket;
      try { created = socketFactory(endpoint); socket = created; } finally { constructing = false; }
      // Native close while CONNECTING aborts the handshake. Also guard a queued late
      // open before the library callback, without allowing it to leak a live socket.
      const lateOpen = (): void => { if (closed) safe(() => created.close()); };
      const detach = (): void => {
        nativeDone = true;
        safe(() => handshake.abort());
        safe(() => created.removeEventListener('open', lateOpen));
        safe(() => created.removeEventListener('close', detach));
        if (!closed) { closed = true; safe(callbacks.closed); }
        maybeRetired();
      };
      try {
        // Own the socket before any callback-bearing setup. Partial listener failure cannot erase it.
        created.addEventListener('close', detach);
        created.addEventListener('open', lateOpen);
        if (closed) safe(() => created.close());
      } catch (error) { cleanupFailed = true; safe(() => created.close()); throw error; }
      return created;
    }
    Object.assign(ExactSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
    const relay = new AbstractRelay(endpoint, {
      verifyEvent: () => false,
      websocketImplementation: ExactSocket as unknown as typeof WebSocket,
      enablePing: false, enableReconnect: false, idleTimeout: 0,
    });
    // This method is a documented public seam in the installed library types.
    relay._onmessage = (event: MessageEvent<unknown>) => { if (!closed) callbacks.receive(event.data); };
    relay.onclose = () => { if (!closed) { closed = true; callbacks.closed(); } };
    return {
      async connect() {
        if (closed) throw new Error('Closed');
        // Binding owns timeout and cancellation; close may leave this promise pending.
        rawPending++;
        try { await relay.connect({ abort: handshake.signal }); }
        finally { rawPending--; handshake.signal.onabort = null; maybeRetired(); }
        if (closed || !relay.connected || socket?.readyState !== 1) throw new Error('Closed');
      },
      sendWire(frame) {
        if (closed || !relay.connected || !socket || socket.readyState !== 1
          || socket.bufferedAmount > maxBufferedBytes) throw new Error('Socket unavailable');
        // No await between final connection guard and actual exact-byte send.
        socket.send(frame);
      },
      retired,
      close() {
        closed = true;
        safe(() => handshake.abort());
        try { relay.close(); }
        catch (error) { cleanupFailed = true; throw error; }
        finally { safe(() => { if (socket) socket.onmessage = null; }); maybeRetired(); }
      },
    };
  };
}
