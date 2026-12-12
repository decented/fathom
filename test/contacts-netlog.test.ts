import { describe, expect, it } from 'vitest';
import { hostPortOf, netLogHostsOf, unexpectedContacts } from './e2e/fixtures/contacts';

// The witness of the contacts test (test/e2e/contacts.spec.ts, fixtures/contacts.ts): Chromium's net-log reduced to the non-local hosts it names, on a synthetic log.
describe('netLogHostsOf', () => {
  const events = [
    { params: { url: 'https://localhost:4444/_app/x.js' } }, { params: { url: 'wss://127.0.0.1:5555/' } }, { params: { host: 'localhost' } }, { params: { host: '127.0.0.1' } },
    { params: { url: 'http://127.0.0.1:7777/' } }, // the proxy itself
    { params: { url: 'wss://relay.example/' } }, { params: { url: 'https://media.example:8443/abc' } }, { params: { url: 'http://plain.example/' } },
    { params: { host: 'relay.example' } }, { params: { host: 'https://~notfound' } }, { params: { host: 'other.example' } }, { params: {} }, {}, { params: { url: 'not a url' } },
  ];
  it('keeps the non-local URLs with the port the scheme implies, and the non-local lookups, and drops localhost, the proxy and the resolver\'s placeholder', () => {
    const { requested, resolved, lookups } = netLogHostsOf(events, 7777);
    expect([...requested].sort()).toEqual(['media.example:8443', 'plain.example:80', 'relay.example:443']);
    expect([...resolved].sort()).toEqual(['other.example', 'relay.example']);
    expect(lookups, 'the placeholder is a lookup, counted once').toBe(1);
  });

  // The resolver rule (MAP * ~NOTFOUND) rewrites a name before the lookup, so the real log holds `https://~notfound` and never the name. The witness counts those lookups, one per source in the log.
  it('counts the lookups the resolver rule rewrote, once per request, in the form the real log has', () => {
    const real = [
      { source: { id: 11 }, params: { host: 'https://~notfound' } }, { source: { id: 11 }, params: { host: 'https://~notfound' } }, { source: { id: 12 }, params: { host: 'wss://~notfound:443' } },
      { source: { id: 13 }, params: { host: 'http://localhost:4000' } }, { source: { id: 14 }, params: { url: 'https://~notfound/' } },
    ];
    expect(netLogHostsOf(real).lookups).toBe(2);
    expect(netLogHostsOf(real).resolved.size).toBe(0);
    expect(netLogHostsOf([{ source: { id: 1 }, params: { host: 'http://localhost:4000' } }]).lookups).toBe(0);
  });

  it('does not count the browser\'s own network quality estimator, which looks up the first host a page asks for, but counts a connection job\'s lookup', () => {
    const NQE = 7, QUIC = 9;
    const events = [{ source: { id: 2, type: NQE }, params: { host: 'https://~notfound' } }, { source: { id: 19, type: QUIC }, params: { host: 'https://~notfound' } }];
    expect(netLogHostsOf(events, undefined, NQE).lookups).toBe(1);
    expect(netLogHostsOf(events.slice(0, 1), undefined, NQE).lookups).toBe(0);
    expect(netLogHostsOf(events).lookups, 'without the estimator\'s number both are counted').toBe(2);
  });
});

describe('the contacts assertions', () => {
  it('spells a URL as host:port, with the default port of its scheme', () => {
    expect(hostPortOf('wss://relay.primal.net')).toBe('relay.primal.net:443');
    expect(hostPortOf('https://cdn.example:8443/x')).toBe('cdn.example:8443');
    expect(hostPortOf('ws://Relay.Example')).toBe('relay.example:80');
  });
  it('names the contacts outside the allowed set, and none when there are none', () => {
    const allowed = new Set(['a.example:443', 'b.example:443']);
    expect(unexpectedContacts(['a.example:443'], allowed)).toEqual([]);
    expect(unexpectedContacts(['b.example:443', 'extra.example:443', 'a.example:80'], allowed)).toEqual(['a.example:80', 'extra.example:443']);
  });
});
