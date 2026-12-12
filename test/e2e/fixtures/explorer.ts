import { createHash } from 'node:crypto';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { BLOCK_358391 as REAL } from '../../fixtures/bitcoin-blocks';
import type { TlsMaterial } from './tls';

// A stand-in for a block explorer's Esplora API (src/lib/app/proof-endpoints.json names the real ones), for the end-to-end tests of the online check on /verify. Nothing here reaches a real explorer.

export interface FakeBlock { hash: string; header: string }

/** A header like block 358391's (its version, time, target and nonce) with this merkle root (64 hex, header order), and the hash explorers print for it. */
export function fakeBlock(rootHex: string): FakeBlock {
  const header = Buffer.from(REAL.header, 'hex');
  Buffer.from(rootHex, 'hex').copy(header, 36);
  const once = createHash('sha256').update(header).digest();
  const hash = Buffer.from(createHash('sha256').update(once).digest()).reverse().toString('hex');
  return { hash, header: header.toString('hex') };
}

/** The bytes of a minimal OpenTimestamps proof file for a batch id: SHA-256 file hash over the id, no operation, and one Bitcoin attestation naming block 358391 (so the attestation's message is the batch id). */
export function proofForBatch(batchId: string): Buffer {
  return Buffer.concat([
    Buffer.from('AE9wZW5UaW1lc3RhbXBzAABQcm9vZgC/ieLohOiSlAEI', 'base64'), // the 31-byte magic, version 1 and the SHA-256 file-hash op
    Buffer.from(batchId, 'hex'),
    // 358391 as a little-endian base-128 varuint is f7 ef 15 (0x77 + (0x6f << 7) + (0x15 << 14)).
    Buffer.from([0x00, 0x05, 0x88, 0x96, 0x0d, 0x73, 0xd7, 0x19, 0x01, 0x03, 0xf7, 0xef, 0x15]),
  ]);
}

export interface ExplorerFixture {
  /** The port on this machine, for a proxy route. */
  port: number;
  /** Every request path asked of it, in order. */
  requests: string[];
  close(): Promise<void>;
}

/** An https server answering `/api/block-height/{n}` and `/api/block/{hash}/header` from `chain`, with the CORS header the real explorers send. */
export async function createExplorerServer(options: { tls: TlsMaterial; chain: ReadonlyMap<number, FakeBlock> }): Promise<ExplorerFixture> {
  const requests: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer(options.tls, (request, response) => {
    const path = new URL(request.url ?? '/', 'https://fixture.invalid').pathname;
    requests.push(path);
    const headers = { 'access-control-allow-origin': '*', 'content-type': 'text/plain' };
    const byHeight = /^\/api\/block-height\/(\d+)$/.exec(path);
    const byHash = /^\/api\/block\/([0-9a-f]{64})\/header$/.exec(path);
    const block = byHeight ? options.chain.get(Number(byHeight[1])) : [...options.chain.values()].find((b) => b.hash === byHash?.[1]);
    if (!block) return void response.writeHead(404, headers).end('Block not found');
    response.writeHead(200, headers).end(byHeight ? block.hash : block.header);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    requests,
    close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
  };
}
