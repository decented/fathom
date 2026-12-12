import { describe, expect, it } from 'vitest';
import { browserEndpointCodec } from './sync-endpoint';
describe('storage endpoint canonicalization', () => {
  it('deduplicates root, host and default-port aliases but preserves path/query semantics', () => {
    const result = browserEndpointCodec.normalize({ mode: 2, relays: ['wss://EXAMPLE.com:443/', 'wss://example.com', 'wss://example.com/relay', 'wss://example.com/relay/', 'wss://example.com/?a=1&b=2', 'wss://example.com/?b=2&a=1', 'wss://example.com/?'], media: ['https://MEDIA.example:443/', 'https://media.example'] });
    expect(result.invalid).toEqual([]); expect(result.relays).toHaveLength(6); expect(result.media).toHaveLength(1);
    expect(result.relays.find((r) => r.id === 'wss://example.com')?.aliases).toHaveLength(2);
    expect(result.relays.map((r) => r.id)).toContain('wss://example.com/relay/');
  });
  it('rejects credentials, fragments, whitespace, insecure protocols and media non-root resources', () => {
    const result = browserEndpointCodec.normalize({ mode: 2, relays: ['wss://user:pass@example.com', 'wss://example.com/#', 'ws://example.com', ' wss://example.com', 'not-a-url'], media: ['https://example.com/path', 'https://example.com/?token=secret', 'https://example.com/#fragment', 'http://example.com'] });
    expect(result.relays).toEqual([]); expect(result.media).toEqual([]); expect(result.invalid).toHaveLength(9);
  });
  it('has stable ordering and does not invent public mode3 targets', () => {
    const input = { mode: 2 as const, relays: ['wss://z.example', 'wss://a.example'], media: [] };
    expect(browserEndpointCodec.normalize(input)).toEqual(browserEndpointCodec.normalize({ ...input, relays: [...input.relays].reverse() }));
    expect(browserEndpointCodec.normalize({ mode: 3, relay: 'wss://private.example', media: 'https://private.example', self: 'a'.repeat(64) })).toEqual({ mode: 3, relays: [], media: [], invalid: [] });
  });
});

describe('media upload authorization hostname', () => {
  const host = (origin: string) => browserEndpointCodec.mediaAuthHost!(origin);

  it.each([
    ['https://media.example', 'media.example'],
    ['https://media.example:8443', 'media.example'],
    ['https://media.example:65535', 'media.example'],
    ['https://media', 'media'],
    ['https://localhost', 'localhost'],
    ['https://a', 'a'],
    ['https://a-b.example', 'a-b.example'],
    ['https://123.example', '123.example'],
    ['https://xn--bcher-kva.example', 'xn--bcher-kva.example'],
  ])('returns only the DNS hostname for canonical origin %s', (origin, expected) => {
    expect(host(origin)).toBe(expected);
  });

  it.each([
    'https://MEDIA.example', 'HTTPS://media.example', 'https://media.example:443',
    'https://media.example/', 'https://media.example/path', 'https://media.example/.',
    'https://media.example?', 'https://media.example/?a=1', 'https://media.example#',
    'https://user@media.example', 'https://user:pass@media.example',
    'https://bücher.example', 'https://%6dedia.example', 'https://media.example:08443',
    'http://media.example', 'wss://media.example', '//media.example', 'not-a-url',
    ' https://media.example', 'https://media.example\n', 'https://me\tdia.example',
    'https:\\media.example', 'https://media.example\u0000',
  ])('refuses a noncanonical or non-root origin %j', (origin) => {
    expect(host(origin)).toBeNull();
  });

  it.each([
    'https://127.0.0.1', 'https://127.0.0.1:8443', 'https://0.0.0.0', 'https://255.255.255.255',
    'https://127.1', 'https://2130706433', 'https://0x7f000001', 'https://0177.0.0.1',
    'https://[::1]', 'https://[2001:db8::1]:8443', 'https://[::ffff:127.0.0.1]',
    'https://media.example.', 'https://media.', 'https://-media.example', 'https://media-.example',
    'https://media_example', 'https://media..example', 'https://xn--.example',
  ])('refuses IP and unsupported DNS hosts %s', (origin) => {
    expect(host(origin)).toBeNull();
  });

  it('enforces DNS label and total hostname lengths exactly', () => {
    const label = 'a'.repeat(63), maximum = [label, label, label, 'b'.repeat(61)].join('.');
    expect(maximum.length).toBe(253);
    expect(host('https://' + label)).toBe(label);
    expect(host('https://' + maximum)).toBe(maximum);
    expect(host('https://' + 'a'.repeat(64))).toBeNull();
    expect(host('https://' + maximum + 'b')).toBeNull();
  });

  it('uses normalized IDNA/aliases while retaining auth-unsupported normalization targets', () => {
    const storage = { mode: 2 as const, relays: [], media: [
      'https://BÜCHER.example:443/', 'https://xn--bcher-kva.example',
      'https://0x7f000001', 'https://127.0.0.1/', 'https://[::1]',
      'https://media.example.', 'https://media_example',
    ] };
    const before = browserEndpointCodec.normalize(storage);
    expect(before.invalid).toEqual([]);
    expect(before.media).toEqual([
      { id: 'https://127.0.0.1', url: 'https://127.0.0.1', aliases: ['https://0x7f000001', 'https://127.0.0.1/'] },
      { id: 'https://[::1]', url: 'https://[::1]', aliases: ['https://[::1]'] },
      { id: 'https://media.example.', url: 'https://media.example.', aliases: ['https://media.example.'] },
      { id: 'https://media_example', url: 'https://media_example', aliases: ['https://media_example'] },
      { id: 'https://xn--bcher-kva.example', url: 'https://xn--bcher-kva.example', aliases: ['https://BÜCHER.example:443/', 'https://xn--bcher-kva.example'] },
    ]);
    expect(before.media.map((target) => host(target.id))).toEqual([null, null, null, null, 'xn--bcher-kva.example']);
    expect(browserEndpointCodec.normalize(storage)).toEqual(before);
  });
});
