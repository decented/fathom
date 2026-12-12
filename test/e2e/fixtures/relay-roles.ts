import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { wireJson } from '../../../src/lib/core/events/wire';
import { createRelayBinding, type IdentityPublicationOutcome, type RelayBindingPorts } from '../../../src/lib/platform/browser/relay-binding';
import { nostrConnectionFactory } from '../../../src/lib/platform/browser/nostr-connection';

export function createRelayRolesFixture() {
  const device = crypto.getRandomValues(new Uint8Array(32));
  const publicKey = getPublicKey(device);
  const connections: { endpoint: string; received: number; retired: boolean; retirement: Promise<void> }[] = [];
  const notifications: { endpoint: string; connectionId: string }[] = [];
  const jobs = new Map<string, { controller: AbortController; result: Promise<IdentityPublicationOutcome>; outcome?: IdentityPublicationOutcome; wire: string; id: string }>();
  let authLookups = 0, authCalls = 0;
  const nativeFactory = nostrConnectionFactory(target => new WebSocket(target));
  const ports: RelayBindingPorts = {
    principal: publicKey, connectionNonce: 'native-roles-' + Date.now(),
    connectionFactory(endpoint, callbacks) {
      const state = { endpoint, received: 0, retired: false, retirement: Promise.resolve() };
      const connection = nativeFactory(endpoint, { receive(raw) { state.received++; callbacks.receive(raw); }, closed: callbacks.closed });
      state.retirement = connection.retired.then(() => { state.retired = true; });
      connections.push(state);
      return connection;
    },
    clock: { nowSeconds: () => Math.floor(Date.now() / 1000) },
    timers: { schedule(ms, fn) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); } },
    cancellation() { const controller = new AbortController(); return { signal: controller.signal, abort: () => controller.abort() }; },
  };
  Object.defineProperty(ports, 'authenticate', { enumerable: true, get() {
    authLookups++;
    return async (request: { endpoint: string; challenge: string }) => {
      authCalls++;
      const event = finalizeEvent({ kind: 22242, content: '', created_at: Math.floor(Date.now() / 1000), tags: [['relay', request.endpoint], ['challenge', request.challenge]] }, device);
      return { kind: 'signed' as const, eventId: event.id, eventWire: wireJson(event) };
    };
  } });
  const binding = createRelayBinding(ports);
  binding.subscribeConnection(event => notifications.push(event));
  return {
    start(role: 'device' | 'identity' | 'calendar', endpoint: string, label: string) {
      if (jobs.has(label)) throw Error('Duplicate fixture job');
      const outer = crypto.getRandomValues(new Uint8Array(32));
      let event;
      // A calendar event (spec 09 B.3) is signed by a page-only synthetic calendar key, never the device key.
      try { event = finalizeEvent({ kind: role === 'device' ? 4460 : role === 'identity' ? 1059 : 30871, created_at: Math.floor(Date.now() / 1000), content: 'synthetic ciphertext ' + label,
        tags: role === 'identity' ? [['p', publicKey]] : role === 'calendar' ? [['d', 'cd'.repeat(16)], ['n', '1']] : [] }, role === 'device' ? device : outer); }
      finally { outer.fill(0); }
      const wire = wireJson(event), controller = new AbortController();
      const result = role === 'device' ? binding.send({ endpoint, eventId: event.id, eventWire: wire }, controller.signal)
        : role === 'identity' ? binding.publishIdentity({ endpoint, eventId: event.id, eventWire: wire }, controller.signal)
        : binding.beginCalendarPublication({ endpoint, eventId: event.id, eventWire: wire }, controller.signal).result;
      const job: { controller: AbortController; result: Promise<IdentityPublicationOutcome>; outcome?: IdentityPublicationOutcome; wire: string; id: string } = { controller, result, wire, id: event.id };
      jobs.set(label, job); void result.then(outcome => { job.outcome = outcome; });
      return { id: event.id, wire };
    },
    cancel(label: string) { jobs.get(label)!.controller.abort(); },
    report() { return { publicKey, authLookups, authCalls, notifications: [...notifications],
      connections: connections.map(({ endpoint, received, retired }) => ({ endpoint, received, retired })),
      outcomes: Object.fromEntries([...jobs].map(([label, job]) => [label, job.outcome ?? null])) }; },
    async close() {
      for (const job of jobs.values()) job.controller.abort();
      await binding.close();
      await Promise.all([...jobs.values()].map(job => job.result));
      await Promise.all(connections.map(connection => connection.retirement));
      device.fill(0);
    },
  };
}
export type RelayRolesFixture = ReturnType<typeof createRelayRolesFixture>;
