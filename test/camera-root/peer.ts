import { encrypt, getConversationKey } from 'nostr-tools/nip44';
import { finalizeEvent } from 'nostr-tools/pure';
import { ControlledSignetSocket } from '../fixtures/signet-sdk-transport';

/** Adds only a controlled signer's real encrypted nostrconnect approval event to
 * the existing public WebSocket peer. No SDK internals or native socket access. */
export class RootSignetSocket extends ControlledSignetSocket {
  static instances: RootSignetSocket[] = [];
  static approval: { client: string; secret: string } | null = null;
  static approvals = 0;
  private readonly filters = new Map<string, { '#p'?: string[]; kinds?: number[] }>();
  constructor(url: string) { super(url); RootSignetSocket.instances.push(this); }
  override send(data: string): void {
    const frame = JSON.parse(data) as unknown[];
    if (frame[0] === 'REQ') this.filters.set(frame[1] as string, frame[2] as { '#p'?: string[]; kinds?: number[] });
    else if (frame[0] === 'CLOSE') this.filters.delete(frame[1] as string);
    super.send(data);
    if (frame[0] === 'REQ') this.approve();
  }
  static authorize(uri: string): void {
    const parsed = new URL(uri), secret = parsed.searchParams.get('secret');
    if (parsed.protocol !== 'nostrconnect:' || !/^[0-9a-f]{64}$/.test(parsed.hostname) || !secret) throw Error('invalid actual SDK pairing URI');
    RootSignetSocket.approval = { client: parsed.hostname, secret };
    for (const socket of RootSignetSocket.instances) socket.approve();
  }
  private approve(): void {
    const approval = RootSignetSocket.approval; if (!approval || this.readyState !== 1) return;
    for (const [id, filter] of this.filters) {
      if (!filter['#p']?.includes(approval.client) || !filter.kinds?.includes(24133)) continue;
      const event = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', approval.client]],
        content: encrypt(JSON.stringify({ id: 'root-fixture-approval', result: approval.secret }), getConversationKey(ControlledSignetSocket.remoteSecret, approval.client)) }, ControlledSignetSocket.remoteSecret);
      queueMicrotask(() => { if (this.readyState === 1) { RootSignetSocket.approvals++; this.onmessage?.({ data: JSON.stringify(['EVENT', id, event]) } as MessageEvent); } });
    }
  }
}
