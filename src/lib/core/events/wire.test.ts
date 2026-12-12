import { describe, expect, it } from 'vitest';
import { newDeviceKey, signFactEvent } from './fact-event';
import { insecureSeededRng } from '../ports';
import { parseWire, wireJson } from './wire';

describe('wire form (spec 05 §4)', () => {
  const key = newDeviceKey(insecureSeededRng('wire-test'));
  const ev = signFactEvent({ key, tierId: 'ab'.repeat(16), counter: 1, content: 'x', createdAt: 5 });

  it('writes exactly the seven fields in the fixed order', () => {
    const text = wireJson({ ...ev, extra: 'ignored' } as typeof ev);
    expect(Object.keys(JSON.parse(text))).toEqual(['id', 'pubkey', 'created_at', 'kind', 'tags', 'content', 'sig']);
    expect(text.startsWith('{"id":"')).toBe(true);
  });

  it('round-trips byte for byte, whatever the key order of the object it came from', () => {
    const text = wireJson(ev);
    expect(wireJson(parseWire(text) as typeof ev)).toBe(text);
    const shuffled = { sig: ev.sig, content: ev.content, tags: ev.tags, kind: ev.kind, created_at: ev.created_at, pubkey: ev.pubkey, id: ev.id };
    expect(wireJson(shuffled)).toBe(text);
  });

  it('parseWire never throws and gives null on bad JSON', () => {
    expect(parseWire('{nope')).toBeNull();
    expect(parseWire('')).toBeNull();
    expect(parseWire('{"a":1}')).toEqual({ a: 1 });
  });
});
