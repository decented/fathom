import { decrypt, encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { SignedEvent } from '../../src/lib/core/ports';

// Real NIP46 request/reply crypto over a controlled WebSocket seam. This opens no
// native sockets. CLOSING/CLOSED sends follow WHATWG discard semantics.
export type SignetSdkRequest = { id: string; method: string; params: string[] };
export class ControlledSignetSocket {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  static remoteSecret = new Uint8Array(32).fill(0x22); static identitySecret = new Uint8Array(32).fill(0x33);
  static observe: ((request: SignetSdkRequest) => void | Promise<void>) | null = null;
  static observerErrors: string[] = [];
  static configure(remote: Uint8Array, identity: Uint8Array = remote): void {
    const remoteCopy = new Uint8Array(remote), identityCopy = new Uint8Array(identity);
    this.remoteSecret.fill(0); this.identitySecret.fill(0); this.remoteSecret = remoteCopy; this.identitySecret = identityCopy;
  }
  static all: ControlledSignetSocket[] = []; static requests: SignetSdkRequest[] = [];
  static holdConnect = false; static acknowledge = true; static releaseConnect: (() => void) | null = null;
  static holdSwitch = false; static releaseSwitch: (() => void) | null = null;
  static discardedFrames: string[] = [];
  readonly CONNECTING = 0; readonly OPEN = 1; readonly CLOSING = 2; readonly CLOSED = 3;
  readyState = 0; bufferedAmount = 0; protocol = ''; extensions = ''; binaryType = 'blob';
  onopen: ((event: Event) => void) | null = null; onerror: ((event: Event) => void) | null = null;
  onclose: ((event: Event) => void) | null = null; onmessage: ((event: MessageEvent) => void) | null = null;
  private readonly subscriptions = new Set<string>();
  constructor(readonly url: string) {
    ControlledSignetSocket.all.push(this);
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(new Event('open')); } });
  }
  private emit(frame: unknown[]): void {
    queueMicrotask(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent); });
  }
  send(data: string): void {
    if (this.readyState === 0) throw new DOMException('test socket is connecting', 'InvalidStateError');
    // WHATWG send(): CLOSING/CLOSED data is discarded. nostr-tools can queue
    // a harmless CLOSE before pool.destroy synchronously closes the socket.
    if (this.readyState !== 1) { ControlledSignetSocket.discardedFrames.push((JSON.parse(data) as string[])[0]!); return; }
    const frame = JSON.parse(data) as unknown[];
    if (frame[0] === 'REQ') { const id = frame[1] as string; this.subscriptions.add(id); this.emit(['EOSE', id]); return; }
    if (frame[0] === 'CLOSE') { this.subscriptions.delete(frame[1] as string); return; }
    if (frame[0] !== 'EVENT') return;
    const event = frame[1] as SignedEvent;
    if (!verifyEvent(event)) throw Error('SDK sent an invalid signed NIP46 request');
    const conversation = getConversationKey(ControlledSignetSocket.remoteSecret, event.pubkey);
    const request = JSON.parse(decrypt(event.content, conversation)) as SignetSdkRequest;
    ControlledSignetSocket.requests.push(request);
    if (ControlledSignetSocket.acknowledge) this.emit(['OK', event.id, true, '']);
    const respond = (): void => {
      let result: string;
      switch (request.method) {
        case 'connect': result = 'ack'; break;
        case 'get_public_key': result = getPublicKey(ControlledSignetSocket.identitySecret); break;
        case 'switch_relays': result = 'null'; break;
        case 'ping': result = 'pong'; break;
        case 'nip44_encrypt': result = encrypt(request.params[1]!, getConversationKey(ControlledSignetSocket.identitySecret, request.params[0]!)); break;
        case 'nip44_decrypt': result = decrypt(request.params[1]!, getConversationKey(ControlledSignetSocket.identitySecret, request.params[0]!)); break;
        case 'sign_event': result = JSON.stringify(finalizeEvent(JSON.parse(request.params[0]!), ControlledSignetSocket.identitySecret)); break;
        default: throw Error('unexpected actual SDK method: ' + request.method);
      }
      const response = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', event.pubkey]],
        content: encrypt(JSON.stringify({ id: request.id, result }), conversation) }, ControlledSignetSocket.remoteSecret);
      for (const id of this.subscriptions) this.emit(['EVENT', id, response]);
    };
    if (request.method === 'connect' && ControlledSignetSocket.holdConnect) ControlledSignetSocket.releaseConnect = respond;
    else if (request.method === 'switch_relays' && ControlledSignetSocket.holdSwitch) ControlledSignetSocket.releaseSwitch = respond;
    else if (ControlledSignetSocket.observe) {
      const observe = ControlledSignetSocket.observe;
      void Promise.resolve().then(() => observe(request)).then(respond, error => { ControlledSignetSocket.observerErrors.push(String(error)); respond(); });
    } else respond();
  }
  close(): void { this.readyState = 3; this.subscriptions.clear(); this.onclose?.(new Event('close')); }
  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean { return true; }
}
