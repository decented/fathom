import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { verifyEvent } from 'nostr-tools/pure';
import { WebSocket, WebSocketServer } from 'ws';
import type { FiniteFactQuery } from '../../../src/lib/core/sync/finite-receive-types';
import type { SignedEvent } from '../../../src/lib/core/ports';
import { wireJson } from '../../../src/lib/core/events/wire';

export type ReceiveServerMode = 'normal' | 'short-page' | 'auth-hint' | 'held' | 'flood' | 'wrong-id' | 'old-id';

/** A loopback-only relay; credentials are verified but never retained in evidence. */
export async function createReceiveServer(tls: { key: Buffer; cert: Buffer }) {
  const server = createServer(tls, (_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ server });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const endpoint = `wss://127.0.0.1:${(server.address() as AddressInfo).port}/facts/?a=1&b=2`;
  let source = '', receiver = '', expectedWire = '', expectedQuery: FiniteFactQuery | null = null;
  let mode: ReceiveServerMode = 'normal', connectionSerial = 0, publication: SignedEvent | null = null;
  let other: SignedEvent | null = null;
  const filters: FiniteFactQuery['filter'][] = [];
  const errors: string[] = [], subscriptions: string[] = [], publishedWires: string[] = [];
  const evidence = { connections: 0, sourceAuth: 0, receiverAuth: 0, requests: 0, closes: 0, delivered: 0 };
  const held: { socket: WebSocket; id: string }[] = [];
  function sameFilter(raw: unknown, expected: FiniteFactQuery['filter']): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const candidate = raw as Record<string, unknown>;
    const fields = ['kinds', 'authors', '#v', 'ids', 'limit', 'since', 'until'];
    return Object.keys(candidate).every((key) => fields.includes(key))
      && fields.every((key) => JSON.stringify(candidate[key]) === JSON.stringify(expected[key as keyof typeof expected]));
  }
  function sendEvents(socket: WebSocket, id: string): void {
    if (socket.readyState !== WebSocket.OPEN || !publication) return;
    if (mode === 'old-id' && other) socket.send(JSON.stringify(['EVENT', 'previous-id-query', other]));
    const count = mode === 'flood' ? 300 : 1;
    for (let index = 0; index < count; index++) {
      socket.send(JSON.stringify(['EVENT', id, mode === 'wrong-id' && other ? other : publication])); evidence.delivered++;
    }
    socket.send(JSON.stringify(['EOSE', id, mode === 'short-page' ? [] : ['finish', 'future-hint']]));
  }
  sockets.on('connection', (socket, request) => {
    evidence.connections++;
    if (request.url !== '/facts/?a=1&b=2') errors.push('Relay endpoint changed');
    const challenge = 'finite-browser-' + ++connectionSerial;
    let authenticated = '';
    socket.send(JSON.stringify(['AUTH', challenge]));
    socket.on('message', (data) => {
      try {
        const frame = JSON.parse(data.toString()) as unknown[];
        if (!Array.isArray(frame)) { errors.push('Malformed outbound relay frame'); return; }
        if (frame[0] === 'AUTH') {
          const event = frame[1] as SignedEvent;
          if (!event || !verifyEvent({ ...event }) || ![source, receiver].includes(event.pubkey)
            || event.kind !== 22242 || event.content !== ''
            || JSON.stringify(event.tags) !== JSON.stringify([['relay', endpoint], ['challenge', challenge]])) {
            errors.push('Invalid device AUTH'); socket.close(); return;
          }
          authenticated = event.pubkey;
          if (authenticated === source) evidence.sourceAuth++; else evidence.receiverAuth++;
          socket.send(JSON.stringify(['OK', event.id, true, ''])); return;
        }
        if (frame[0] === 'EVENT') {
          const event = frame[1] as SignedEvent;
          if (!event || !verifyEvent({ ...event }) || event.pubkey !== source || event.kind !== 4460 || wireJson(event) !== expectedWire) {
            errors.push('Publication wire or author changed'); socket.close(); return;
          }
          publishedWires.push(data.toString());
          if (authenticated !== source) { socket.send(JSON.stringify(['OK', event.id, false, 'auth-required: device authentication'])); return; }
          publication = event; socket.send(JSON.stringify(['OK', event.id, true, ''])); return;
        }
        if (frame[0] === 'REQ') {
          const id = frame[1];
          evidence.requests++;
          if (typeof id !== 'string' || !id || id.length > 64 || frame.length !== 3 || !expectedQuery
            || !sameFilter(frame[2], expectedQuery.filter)) {
            errors.push('Query scope changed'); socket.close(); return;
          }
          subscriptions.push(id);
          filters.push(frame[2] as FiniteFactQuery['filter']);
          if (authenticated !== receiver) {
            if (mode === 'auth-hint') socket.send(JSON.stringify(['EOSE', id, ['auth', 'finish', 'unknown-hint']]));
            else socket.send(JSON.stringify(['CLOSED', id, 'auth-required: device authentication']));
            return;
          }
          if (mode === 'held') {
            // Wrong subscription must never reach core, even while the real query waits.
            if (publication) socket.send(JSON.stringify(['EVENT', 'unrequested-subscription', publication]));
            held.push({ socket, id });
          } else sendEvents(socket, id);
          return;
        }
        if (frame[0] === 'CLOSE') { evidence.closes++; return; }
        errors.push('Unexpected outbound relay frame');
      } catch { errors.push('Malformed outbound relay JSON'); }
    });
  });
  return {
    endpoint, errors, evidence, subscriptions, publishedWires, filters,
    configure(input: { sourceDevice: string; receiverDevice: string; eventWire: string; otherEventWire: string }) {
      source = input.sourceDevice; receiver = input.receiverDevice; expectedWire = input.eventWire;
      other = JSON.parse(input.otherEventWire) as SignedEvent;
      if (!verifyEvent({ ...other }) || other.id === JSON.parse(input.eventWire).id) throw Error('Invalid other fixture fact');
    },
    query(query: FiniteFactQuery) { expectedQuery = query; },
    setMode(value: ReceiveServerMode) { mode = value; },
    release() { for (const value of held.splice(0)) sendEvents(value.socket, value.id); },
    get heldQueries() { return held.length; },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((done) => sockets.close(() => done()));
      server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
