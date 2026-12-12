import { describe, expect, it, vi } from 'vitest';
import { META, outboxKeyOf } from './store';
import type { BlobRow, DeletedRow, DraftRow, EventRow, OutboxRow, ParkedRow, Store, StoreTestHooks } from './store';

// Shared tests for every Store implementation (spec 05 §4). Imported by the *.test.ts of each; not a test file itself.

const ev = (id: string, extra: Partial<EventRow> = {}): EventRow => ({ id, wire: `{"id":"${id}"}`, kind: 4460, author: 'aa', v: '1', c: 1, authored: false, storedAt: 100, ...extra });
const parked = (id: string): ParkedRow => ({ id, wire: `{"id":"${id}"}`, author: 'bb', reason: 'unknown-device', since: 5, nextRetry: null });
const outbox = (label: string): OutboxRow => {
  const ref = label.slice(1).padStart(2, '0').repeat(32);
  return { id: outboxKeyOf({ type: 'event', ref }), type: 'event', ref, relays: { 'wss://r': { state: 'pending', attempts: 0, nextAt: null } }, createdAt: 7 };
};
const blob = (sha256: string, bytes: Uint8Array): BlobRow => ({ sha256, bytes, servers: { 'https://s': 'pending' } });
const draft = (id: string, extra: Partial<DraftRow> = {}): DraftRow => ({ id, iv: Uint8Array.of(1, 2, 3), data: Uint8Array.of(9, 8, 7, 6), updatedAt: 50, ...extra });
const gone = (id: string): DeletedRow => ({ id, type: 'event', author: 'aa', c: 3, at: 9 });

export function storeContract(name: string, make: () => Promise<Store & { hooks: StoreTestHooks }>): void {
  describe(`Store contract: ${name}`, () => {
    it('puts and reads back every store', async () => {
      const s = await make();
      await s.commit({
        events: { put: [ev('e2'), ev('e1', { authored: true, v: null, c: null })] },
        parked: { put: [parked('p1')] },
        outbox: { put: [outbox('o1')] },
        blobs: { put: [blob('h1', Uint8Array.of(1, 2, 3))] },
        deleted: { put: [gone('d1')] },
        meta: { counter: '4' },
      });
      expect((await s.events()).map((r) => r.id)).toEqual(['e1', 'e2']);
      expect((await s.events())[0]).toEqual(ev('e1', { authored: true, v: null, c: null }));
      expect(await s.parked()).toEqual([parked('p1')]);
      expect(await s.outbox()).toEqual([outbox('o1')]);
      expect(await s.blobHashes()).toEqual(['h1']);
      expect(await s.meta('counter')).toBe('4');
      expect(await s.deletedIds(['d1'])).toEqual(new Set(['d1']));
      await s.close();
    });

    it('finds metadata prefixes with exact JavaScript startsWith semantics through replacement and deletion', async () => {
      const s = await make();
      const names = ['0-before', 'prefix', 'prefix:one', 'prefix:two', 'prefixZ', 'éclair', '😀:opaque', '\uffff:tail', 'z-after'];
      await s.commit({ meta: Object.fromEntries(names.map((key) => [key, 'opaque value'])) });
      for (const prefix of ['', 'prefix', 'prefix:', 'prefix:one', 'prefixZ', 'é', '😀:', '\ud83d', '\uffff:', '0-before', 'z-after', 'prefix:missing', 'prefixY', 'a-before-all', '\uffff:zz']) {
        expect(await s.metaHasPrefix(prefix), prefix).toBe(names.some((name) => name.startsWith(prefix)));
      }
      await s.commit({ meta: { 'prefix:one': 'replacement', 'prefix:two': null } });
      expect(await s.metaHasPrefix('prefix:')).toBe(true);
      await s.commit({ meta: { 'prefix:one': null } });
      expect(await s.metaHasPrefix('prefix:')).toBe(false);
      expect(await s.metaHasPrefix('prefix')).toBe(true);
      await s.close();
    });

    it('metadata prefix presence reads no values, payloads or other inventories and never writes', async () => {
      const s = await make();
      await s.commit({ meta: { 'opaque:proof': 'ciphertext' }, blobs: { put: [blob('hash', Uint8Array.of(1, 2, 3))] } });
      const methods = ['meta', 'blob', 'blobMetadata', 'events', 'parked', 'outbox', 'readAll', 'blobHashes', 'drafts', 'commit'] as const;
      const spies = methods.map((name) => vi.spyOn(s, name).mockImplementation(() => { throw new Error('unexpected value/payload/write access'); }));
      try {
        expect(await s.metaHasPrefix('opaque:')).toBe(true);
        expect(await s.metaHasPrefix('missing:')).toBe(false);
        expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
      } finally { for (const spy of spies) spy.mockRestore(); await s.close(); }
    });

    it('metadata prefix presence observes atomic rollback and follows other reads after close', async () => {
      const s = await make();
      await s.commit({ meta: { 'held:old': 'ciphertext' } });
      s.hooks.beforeComplete = () => { throw new Error('prefix rollback'); };
      await expect(s.commit({ meta: { 'held:old': null, 'new:value': 'not durable' } })).rejects.toThrow('prefix rollback');
      expect(await s.metaHasPrefix('held:')).toBe(true);
      expect(await s.metaHasPrefix('new:')).toBe(false);
      await s.close();
      const [ordinary, prefix] = await Promise.allSettled([s.meta('held:old'), s.metaHasPrefix('held:')]);
      expect(prefix.status).toBe(ordinary.status);
      if (prefix.status === 'fulfilled') expect(prefix.value).toBe(true);
    });

    it('bounds metadata name discovery with exact UTF16 prefix coverage and independent returned arrays', async () => {
      const s = await make();
      const names = ['0-before', 'prefix', 'prefix:one', 'prefix:two', 'prefix:\uffff', 'prefix:\ufffftail', 'prefix:\ud800',
        'prefix:\udfff', 'prefixZ', 'éclair', '😀:opaque', '\uffff', '\uffff\ufffftail', 'z-after'];
      await s.commit({ meta: Object.fromEntries([...names].reverse().map(key => [key, 'opaque value'])) });
      if (await s.meta(META.schema) !== null) names.push(META.schema);
      for (const prefix of ['', 'prefix', 'prefix:', 'prefix:\uffff', 'é', '😀:', '\ud83d', '\uffff', '\uffff\uffff', 'missing']) {
        const expected = names.filter(name => name.startsWith(prefix)).sort();
        for (const limit of [1, 2, 8192]) expect(await s.metaNames(prefix, limit)).toEqual({ names: expected.slice(0, limit), more: expected.length > limit });
      }
      const first = await s.metaNames('prefix:', 2); first.names.splice(0);
      expect((await s.metaNames('prefix:', 2)).names).toHaveLength(2);
      await s.commit({ meta: { 'prefix:one': 'replacement', 'prefix:two': null } });
      expect((await s.metaNames('prefix:', 8192)).names).toEqual(names.filter(name => name.startsWith('prefix:') && name !== 'prefix:two').sort());
      await s.close();
    });

    it('metadata name discovery reads only keys and refuses invalid bounds before other I/O', async () => {
      const s = await make(); await s.commit({ meta: { 'opaque:proof': 'ciphertext' } });
      const methods = ['meta', 'metaHasPrefix', 'blob', 'blobMetadata', 'events', 'parked', 'outbox', 'readAll', 'blobHashes', 'drafts', 'commit'] as const;
      const spies = methods.map(name => vi.spyOn(s, name).mockImplementation(() => { throw Error('unexpected values/inventory/write'); }));
      try {
        expect(await s.metaNames('opaque:', 1)).toEqual({ names: ['opaque:proof'], more: false });
        for (const limit of [0, -1, 1.5, NaN, Infinity, 8193]) await expect(s.metaNames('opaque:', limit)).rejects.toThrow(TypeError);
        await expect(s.metaNames(null as unknown as string, 1)).rejects.toThrow(TypeError);
        await expect(s.metaNames('a'.repeat(257), 1)).rejects.toThrow(TypeError);
        expect(spies.every(spy => spy.mock.calls.length === 0)).toBe(true);
      } finally { for (const spy of spies) spy.mockRestore(); await s.close(); }
    });

    it('refuses oversized matching names before collecting them or returning truncation', async () => {
      const s = await make(), boundary = 'bounded:' + 'a'.repeat(248), oversized = 'bounded:' + 'z'.repeat(249);
      await s.commit({ meta: { [boundary]: 'opaque', [oversized]: 'opaque', ['unrelated:' + 'a'.repeat(256)]: 'opaque' } });
      expect(boundary.length).toBe(256);
      for (const limit of [1, 2, 8192]) await expect(s.metaNames('bounded:', limit)).rejects.toThrow(RangeError);
      await expect(s.metaNames(oversized, 1)).rejects.toThrow(TypeError);
      await s.commit({ meta: { [oversized]: null } });
      expect(await s.metaNames('bounded:', 1)).toEqual({ names: [boundary], more: false });
      await s.close();
    });

    it('reports exact metadata truncation at the whole-inventory cap', async () => {
      const s = await make();
      const names = Array.from({ length: 8192 }, (_, i) => 'opaque:' + String(i).padStart(5, '0'));
      await s.commit({ meta: Object.fromEntries(names.map(name => [name, 'ciphertext'])) });
      expect(await s.metaNames('opaque:', 8192)).toEqual({ names, more: false });
      await s.commit({ meta: { 'opaque:zzzzz': 'extra' } });
      expect(await s.metaNames('opaque:', 8192)).toEqual({ names, more: true });
      expect(await s.metaNames('missing:', 1)).toEqual({ names: [], more: false });
      await s.close();
    });

    it('metadata name discovery follows atomic rollback and ordinary read behavior after close', async () => {
      const s = await make(); await s.commit({ meta: { 'held:old': 'ciphertext' } });
      s.hooks.beforeComplete = () => { throw Error('names rollback'); };
      await expect(s.commit({ meta: { 'held:old': null, 'new:value': 'not durable' } })).rejects.toThrow('names rollback');
      expect(await s.metaNames('held:', 1)).toEqual({ names: ['held:old'], more: false });
      expect(await s.metaNames('new:', 1)).toEqual({ names: [], more: false });
      await s.close();
      const [ordinary, names] = await Promise.allSettled([s.meta('held:old'), s.metaNames('held:', 1)]);
      expect(names.status).toBe(ordinary.status);
      if (names.status === 'fulfilled') expect(names.value).toEqual({ names: ['held:old'], more: false });
    });

    it('keeps an outbox row\'s `needs` list (spec 05 §5)', async () => {
      const s = await make();
      const row: OutboxRow = { ...outbox('o2'), needs: ['aa'.repeat(32), 'bb'.repeat(32)] };
      await s.commit({ outbox: { put: [row, outbox('o1')] } });
      expect(await s.outbox()).toEqual([outbox('o1'), row]);
      await s.close();
    });

    it('keeps the imported mark on events and parked rows (spec 05 §6 step 3)', async () => {
      const s = await make();
      const p: ParkedRow = { ...parked('p1'), imported: true };
      await s.commit({ events: { put: [ev('e1', { imported: true })] }, parked: { put: [p] } });
      expect(await s.events()).toEqual([ev('e1', { imported: true })]);
      expect(await s.parked()).toEqual([p]);
      await s.close();
    });

    it('replaces a row put under the same key', async () => {
      const s = await make();
      await s.commit({ events: { put: [ev('e1', { storedAt: 1 })] } });
      await s.commit({ events: { put: [ev('e1', { storedAt: 2 })] } });
      expect(await s.events()).toEqual([ev('e1', { storedAt: 2 })]);
      await s.close();
    });

    it('deletes rows', async () => {
      const s = await make();
      await s.commit({
        events: { put: [ev('e1'), ev('e2')] },
        parked: { put: [parked('p1')] },
        outbox: { put: [outbox('o1')] },
        blobs: { put: [blob('h1', Uint8Array.of(1))] },
      });
      await s.commit({ events: { del: ['e1'] }, parked: { del: ['p1'] }, outbox: { del: [outbox('o1').id] }, blobs: { del: ['h1'] } });
      expect((await s.events()).map((r) => r.id)).toEqual(['e2']);
      expect(await s.parked()).toEqual([]);
      expect(await s.outbox()).toEqual([]);
      expect(await s.blobHashes()).toEqual([]);
      expect(await s.blob('h1')).toBeNull();
      await s.close();
    });

    it('deleting an absent key is not an error', async () => {
      const s = await make();
      await s.commit({ events: { del: ['nope'] } });
      expect(await s.events()).toEqual([]);
      await s.close();
    });

    it('meta: null deletes the key, a missing key reads null', async () => {
      const s = await make();
      expect(await s.meta('counter')).toBeNull();
      await s.commit({ meta: { counter: '1', mode: '2' } });
      await s.commit({ meta: { counter: null } });
      expect(await s.meta('counter')).toBeNull();
      expect(await s.meta('mode')).toBe('2');
      await s.close();
    });

    it('one commit spans every store', async () => {
      const s = await make();
      await s.commit({ events: { put: [ev('e1')] }, meta: { counter: '1' }, outbox: { put: [outbox('o1')] } });
      await s.commit({ events: { del: ['e1'] }, parked: { put: [parked('p1')] }, meta: { counter: '2' } });
      expect(await s.events()).toEqual([]);
      expect((await s.parked()).length).toBe(1);
      expect((await s.outbox()).length).toBe(1);
      expect(await s.meta('counter')).toBe('2');
      await s.close();
    });

    it('a hook that throws after the puts leaves every store unchanged', async () => {
      const s = await make();
      await s.commit({
        events: { put: [ev('e1')] },
        parked: { put: [parked('p1')] },
        outbox: { put: [outbox('o1')] },
        blobs: { put: [blob('h1', Uint8Array.of(1))] },
        deleted: { put: [gone('d1')] },
        meta: { counter: '1', mode: '1' },
      });
      s.hooks.beforeComplete = () => {
        throw new Error('injected');
      };
      await expect(
        s.commit({
          events: { put: [ev('e2')], del: ['e1'] },
          parked: { put: [parked('p2')], del: ['p1'] },
          outbox: { put: [outbox('o2')], del: [outbox('o1').id] },
          blobs: { put: [blob('h2', Uint8Array.of(2))], del: ['h1'] },
          deleted: { put: [gone('d2')] },
          meta: { counter: '2', mode: null, extra: 'x' },
        }),
      ).rejects.toThrow('injected');
      s.hooks.beforeComplete = undefined;
      expect((await s.events()).map((r) => r.id)).toEqual(['e1']);
      expect((await s.parked()).map((r) => r.id)).toEqual(['p1']);
      expect((await s.outbox()).map((r) => r.id)).toEqual([outbox('o1').id]);
      expect(await s.blobHashes()).toEqual(['h1']);
      expect(await s.deletedIds(['d1', 'd2'])).toEqual(new Set(['d1']));
      expect(await s.meta('counter')).toBe('1');
      expect(await s.meta('mode')).toBe('1');
      expect(await s.meta('extra')).toBeNull();
      // And the store still works afterwards.
      await s.commit({ meta: { counter: '3' } });
      expect(await s.meta('counter')).toBe('3');
      await s.close();
    });

    it('runs the hook once per commit, however many stores it spans', async () => {
      const s = await make();
      let calls = 0;
      s.hooks.beforeComplete = () => {
        calls++;
      };
      await s.commit({ events: { put: [ev('e1')] }, parked: { put: [parked('p1')] }, outbox: { put: [outbox('o1')] }, meta: { counter: '1' } });
      expect(calls).toBe(1);
      await s.close();
    });

    it('a hook that throws on the LAST store of a commit still undoes the earlier stores', async () => {
      // Guards against a commit split into per-store transactions (the earlier ones would already be durable) and
      // against a rollback that only discards queued, not applied, writes.
      const s = await make();
      s.hooks.beforeComplete = () => {
        throw new Error('injected');
      };
      await expect(
        s.commit({ events: { put: [ev('e1')] }, parked: { put: [parked('p1')] }, outbox: { put: [outbox('o1')] }, blobs: { put: [blob('h1', Uint8Array.of(1))] }, deleted: { put: [gone('d1')] }, meta: { counter: '1' } }),
      ).rejects.toThrow('injected');
      s.hooks.beforeComplete = undefined;
      expect(await s.readAll()).toEqual({ events: [], parked: [], outbox: [], blobHashes: [] });
      expect(await s.deletedIds(['d1'])).toEqual(new Set());
      expect(await s.meta('counter')).toBeNull();
      await s.close();
    });

    it('the hook sees the write it is checking', async () => {
      const s = await make();
      let seen: string[] = [];
      s.hooks.beforeComplete = (w) => {
        seen = (w.events?.put ?? []).map((r) => r.id);
      };
      await s.commit({ events: { put: [ev('e1')] } });
      expect(seen).toEqual(['e1']);
      await s.close();
    });

    it('deletedIds returns only the ids present', async () => {
      const s = await make();
      await s.commit({ deleted: { put: [gone('d1'), gone('d2')] } });
      expect(await s.deletedIds(['d1', 'x', 'd2', 'y'])).toEqual(new Set(['d1', 'd2']));
      expect(await s.deletedIds([])).toEqual(new Set());
      await s.close();
    });

    it('deleted.del lifts barrier rows, and one commit that puts and deletes different rows does both', async () => {
      const s = await make();
      await s.commit({ deleted: { put: [gone('d1'), gone('d2')] } });
      await s.commit({ deleted: { del: [{ type: 'event', id: 'd1' }, { type: 'event', id: 'never-there' }] } });
      expect(await s.deletedIds(['d1', 'd2'])).toEqual(new Set(['d2']));
      expect((await s.deletedRows()).map((r) => r.id)).toEqual(['d2']);
      await s.commit({ deleted: { put: [gone('d3')], del: [{ type: 'event', id: 'd2' }] } });
      expect((await s.deletedRows()).map((r) => r.id)).toEqual(['d3']);
      await s.close();
    });

    it('event ids and blob hashes are separate key spaces in deleted: one value as both does not cross over (spec 05 §7)', async () => {
      const s = await make();
      const v = 'ab'.repeat(32);
      // An event row alone does not bar a blob, and a blob row alone does not bar an event.
      await s.commit({ deleted: { put: [{ id: v, type: 'event', author: 'aa', c: 1, at: 1 }] } });
      expect(await s.deletedIds([v])).toEqual(new Set([v]));
      expect(await s.deletedBlobHashes([v])).toEqual(new Set());
      await s.commit({ deleted: { del: [{ type: 'event', id: v }], put: [{ id: v, type: 'blob', author: null, c: null, at: 2 }] } });
      expect(await s.deletedIds([v])).toEqual(new Set());
      expect(await s.deletedBlobHashes([v])).toEqual(new Set([v]));
      // Both rows at once are two rows; lifting one leaves the other.
      await s.commit({ deleted: { put: [{ id: v, type: 'event', author: 'aa', c: 1, at: 3 }] } });
      expect((await s.deletedRows()).map((r) => r.type).sort()).toEqual(['blob', 'event']);
      await s.commit({ deleted: { del: [{ type: 'blob', id: v }] } });
      expect(await s.deletedIds([v])).toEqual(new Set([v]));
      expect(await s.deletedBlobHashes([v])).toEqual(new Set());
      expect((await s.deletedRows()).map((r) => r.type)).toEqual(['event']);
      expect(await s.deletedBlobHashes([])).toEqual(new Set());
      await s.close();
    });

    it('a failed commit that deletes a barrier row keeps it', async () => {
      const s = await make();
      await s.commit({ deleted: { put: [gone('d1')] } });
      s.hooks.beforeComplete = () => {
        throw new Error('boom');
      };
      await expect(s.commit({ deleted: { del: [{ type: 'event', id: 'd1' }] } })).rejects.toThrow('boom');
      s.hooks.beforeComplete = undefined;
      expect(await s.deletedIds(['d1'])).toEqual(new Set(['d1']));
      await s.close();
    });

    it('deletedRows returns every row, or only those by one author', async () => {
      const s = await make();
      expect(await s.deletedRows()).toEqual([]);
      const other: DeletedRow = { id: 'd3', type: 'event', author: 'zz', c: 8, at: 11 };
      const noAuthor: DeletedRow = { id: 'd4', type: 'blob', author: null, c: null, at: 12 };
      await s.commit({ deleted: { put: [gone('d2'), other, gone('d1'), noAuthor] } });
      const all = await s.deletedRows();
      expect([...all].sort((a, b) => a.id.localeCompare(b.id))).toEqual([gone('d1'), gone('d2'), other, noAuthor]);
      const mine = await s.deletedRows('aa');
      expect(mine.map((r) => r.id).sort()).toEqual(['d1', 'd2']);
      expect(mine.every((r) => r.c === 3)).toBe(true);
      expect(await s.deletedRows('nobody')).toEqual([]);
      mine[0]!.c = 99;
      expect((await s.deletedRows('aa'))[0]!.c).toBe(3);
      await s.close();
    });

    it('blob bytes round-trip exactly', async () => {
      const s = await make();
      const bytes = new Uint8Array(256);
      for (let i = 0; i < 256; i++) bytes[i] = i;
      await s.commit({ blobs: { put: [blob('h1', bytes)] } });
      const back = await s.blob('h1');
      expect(back?.bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(back!.bytes)).toEqual(Array.from(bytes));
      expect(back?.servers).toEqual({ 'https://s': 'pending' });
      expect(await s.blob('missing')).toBeNull();
      await s.close();
    });

    it('stores exactly the blob bytes, not the whole buffer behind a subarray', async () => {
      const s = await make();
      const big = new Uint8Array(1000).fill(7);
      big[500] = 1;
      big[501] = 2;
      const view = big.subarray(500, 502);
      await s.commit({ blobs: { put: [blob('h1', view)] } });
      const back = (await s.blob('h1'))!;
      expect(back.bytes.byteOffset).toBe(0);
      expect(back.bytes.buffer.byteLength).toBe(2);
      expect(Array.from(back.bytes)).toEqual([1, 2]);
      await s.close();
    });

    it('readAll returns the same as the separate reads', async () => {
      const s = await make();
      expect(await s.readAll()).toEqual({ events: [], parked: [], outbox: [], blobHashes: [] });
      await s.commit({ events: { put: [ev('e2'), ev('e1')] }, parked: { put: [parked('p1')] }, outbox: { put: [outbox('o1')] }, blobs: { put: [blob('h2', Uint8Array.of(1)), blob('h1', Uint8Array.of(2))] } });
      const all = await s.readAll();
      expect(all).toEqual({ events: await s.events(), parked: await s.parked(), outbox: await s.outbox(), blobHashes: ['h1', 'h2'] });
      expect(all.events.map((r) => r.id)).toEqual(['e1', 'e2']);
      all.events[0]!.wire = 'changed';
      expect((await s.events())[0]!.wire).toBe('{"id":"e1"}');
      await s.close();
    });

    it('readAll never shows half of a concurrent commit', async () => {
      const s = await make();
      const [, all] = await Promise.all([s.commit({ events: { put: [ev('e1')] }, outbox: { put: [outbox('o1')] }, blobs: { put: [blob('h1', Uint8Array.of(1))] } }), s.readAll()]);
      expect(all.events.length).toBe(all.outbox.length);
      expect(all.events.length).toBe(all.blobHashes.length);
      await s.close();
    });

    it('a row mutated after commit does not change the stored copy', async () => {
      const s = await make();
      const e = ev('e1');
      const o = outbox('o1');
      const b = blob('h1', Uint8Array.of(1, 2));
      await s.commit({ events: { put: [e] }, outbox: { put: [o] }, blobs: { put: [b] } });
      e.wire = 'changed';
      o.relays['wss://r']!.state = 'ok';
      b.bytes[0] = 99;
      b.servers['https://s'] = 'ok';
      expect((await s.events())[0]!.wire).toBe('{"id":"e1"}');
      expect((await s.outbox())[0]!.relays['wss://r']!.state).toBe('pending');
      expect((await s.blob('h1'))!.bytes[0]).toBe(1);
      expect((await s.blob('h1'))!.servers['https://s']).toBe('pending');
      await s.close();
    });

    it('an outbox row\'s `needs` is copied, not shared, on the way in and out', async () => {
      const s = await make();
      const row: OutboxRow = { ...outbox('o1'), needs: ['aa'] };
      await s.commit({ outbox: { put: [row] } });
      row.needs!.push('mutated-in');
      (await s.outbox())[0]!.needs!.push('mutated-out');
      expect((await s.outbox())[0]!.needs).toEqual(['aa']);
      await s.close();
    });

    it('a row mutated after it is read does not change the stored copy', async () => {
      const s = await make();
      await s.commit({ events: { put: [ev('e1')] }, outbox: { put: [outbox('o1')] }, blobs: { put: [blob('h1', Uint8Array.of(1, 2))] } });
      (await s.events())[0]!.wire = 'changed';
      (await s.outbox())[0]!.relays['wss://r']!.attempts = 5;
      (await s.blob('h1'))!.bytes[0] = 99;
      expect((await s.events())[0]!.wire).toBe('{"id":"e1"}');
      expect((await s.outbox())[0]!.relays['wss://r']!.attempts).toBe(0);
      expect((await s.blob('h1'))!.bytes[0]).toBe(1);
      await s.close();
    });
    it('blobsHeld reports which of the given hashes are held, by key', async () => {
      const s = await make();
      await s.commit({ blobs: { put: [blob('h1', Uint8Array.of(1)), blob('h3', new Uint8Array(0))] } });
      expect(await s.blobsHeld(['h1', 'h2', 'h3', 'h1'])).toEqual(new Set(['h1', 'h3']));
      expect(await s.blobsHeld([])).toEqual(new Set());
      await s.commit({ blobs: { del: ['h1'] } });
      expect(await s.blobsHeld(['h1', 'h3'])).toEqual(new Set(['h3']));
      await s.close();
    });

    describe('drafts (spec 07 §7: device-local, never synced)', () => {
      it('puts, lists by id, replaces under the same id and deletes', async () => {
        const s = await make();
        expect(await s.drafts()).toEqual([]);
        await s.putDraft(draft('d2'));
        await s.putDraft(draft('d1', { updatedAt: 1 }));
        expect(await s.drafts()).toEqual([draft('d1', { updatedAt: 1 }), draft('d2')]);
        await s.putDraft(draft('d1', { data: Uint8Array.of(5), updatedAt: 2 }));
        expect(await s.drafts()).toEqual([draft('d1', { data: Uint8Array.of(5), updatedAt: 2 }), draft('d2')]);
        await s.deleteDraft('d1');
        await s.deleteDraft('absent');
        expect(await s.drafts()).toEqual([draft('d2')]);
        await s.close();
      });

      it('lists keys and selects draft rows in key order without lending stored bytes', async () => {
        const s = await make();
        expect(await s.draftIds()).toEqual([]);
        for (const id of ['b', 'a.photo', 'a', 'b.video']) await s.putDraft(draft(id));
        expect(await s.draftIds()).toEqual(['a', 'a.photo', 'b', 'b.video']);
        const main = await s.drafts((key) => !key.includes('.'));
        expect(main).toEqual([draft('a'), draft('b')]);
        main[0]!.data.fill(0);
        expect(await s.drafts((key) => key === 'a' || key.startsWith('a.'))).toEqual([draft('a'), draft('a.photo')]);
        expect(await s.drafts(() => false)).toEqual([]);
        await expect(s.drafts(() => { throw new Error('selection failed'); })).rejects.toThrow('selection failed');
        expect(await s.drafts((key) => key === 'a')).toEqual([draft('a')]);
        await s.close();
      });

      it('removes a draft and only the related rows requested, including when the main row is already gone', async () => {
        const s = await make();
        for (const id of ['d1', 'd1.a', 'd1.b', 'd2']) await s.putDraft(draft(id));
        await s.deleteDraft('d1', ['d1.a', 'missing']);
        expect(await s.drafts()).toEqual([draft('d1.b'), draft('d2')]);
        await s.deleteDraft('d1', ['d1.b']);
        expect(await s.drafts()).toEqual([draft('d2')]);
        await s.close();
      });

      it('keeps iv and data as exact-length bytes, copied on the way in and out', async () => {
        const s = await make();
        const buf = Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7);
        const row = draft('d1', { iv: buf.subarray(1, 3), data: buf.subarray(4, 7) });
        await s.putDraft(row);
        row.data[0] = 99;
        row.iv[0] = 99;
        const got = (await s.drafts())[0]!;
        expect([...got.iv]).toEqual([1, 2]);
        expect([...got.data]).toEqual([4, 5, 6]);
        expect(got.data.buffer.byteLength).toBe(3);
        got.data[0] = 77;
        expect([...(await s.drafts())[0]!.data]).toEqual([4, 5, 6]);
        await s.close();
      });

      it('are not in readAll, are not touched by commit, and survive a commit that deletes everything else', async () => {
        const s = await make();
        await s.putDraft(draft('d1'));
        await s.commit({ events: { put: [ev('e1')] }, meta: { counter: '1' } });
        await s.commit({ events: { del: ['e1'] } });
        const all = await s.readAll();
        expect(Object.keys(all).sort()).toEqual(['blobHashes', 'events', 'outbox', 'parked']);
        expect(JSON.stringify(all)).not.toContain('d1');
        expect(await s.drafts()).toEqual([draft('d1')]);
        await s.close();
      });
    });
  });
}

export function typedOutboxAndBlobMetadataContract(name: string, make: () => Promise<Store & { hooks: StoreTestHooks }>): void {
  describe(`Typed queue and blob metadata: ${name}`, () => {
    it('holds equal-ref event/blob rows independently and copies receipt/dependency metadata', async () => {
      const s = await make();
      const hash = 'ab'.repeat(32);
      const event: OutboxRow = { id: `event:${hash}`, type: 'event', ref: hash, createdAt: 1, relays: { r: { state: 'ok', attempts: 1, nextAt: null } }, needs: [hash] };
      const blob: OutboxRow = { id: `blob:${hash}`, type: 'blob', ref: hash, createdAt: 1, relays: {} };
      await s.commit({ outbox: { put: [event, blob] } });
      event.needs!.push('cd'.repeat(32)); event.relays.r!.state = 'refused';
      const rows = await s.outbox();
      expect(rows.map((row) => row.id)).toEqual([blob.id, event.id]);
      expect(rows[1]!.needs).toEqual([hash]);
      expect(rows[1]!.relays.r!.state).toBe('ok');
      rows[1]!.needs!.push('ef'.repeat(32));
      expect((await s.outbox())[1]!.needs).toEqual([hash]);
      await s.commit({ outbox: { del: [event.id] } });
      expect(await s.outbox()).toEqual([blob]);
      await s.close();
    });

    it('copies retained future metadata on both input and output without JSON coercion', async () => {
      const s = await make();
      const item = { label: 'held' };
      const future = { values: [item], alias: item, optional: undefined, bytes: Uint8Array.of(4, 5) };
      const row = { ...outbox('o1'), future };
      const write = { outbox: { put: [row] } };
      await s.commit(write);
      write.outbox.put[0]!.future.values[0]!.label = 'changed after commit';
      future.bytes.fill(0);
      const stored = (await s.outbox())[0] as typeof row;
      expect(stored.future.values).toEqual([{ label: 'held' }]);
      expect(stored.future.alias).toBe(stored.future.values[0]);
      expect(stored.future.bytes).toEqual(Uint8Array.of(4, 5));
      expect(Object.hasOwn(stored.future, 'optional')).toBe(true);
      expect(stored.future.optional).toBeUndefined();
      stored.future.values.push({ label: 'read copy' });
      stored.future.bytes.fill(1);
      expect(((await s.outbox())[0] as typeof row).future).toEqual({ values: [{ label: 'held' }], alias: { label: 'held' }, optional: undefined, bytes: Uint8Array.of(4, 5) });
      await s.close();
    });

    it('returns sorted held-only copied receipts and actual size, and atomically tracks puts/deletes', async () => {
      const s = await make();
      const bytes = Uint8Array.of(9, 1, 2, 3, 8).subarray(1, 4);
      await s.commit({ blobs: { put: [{ sha256: 'b', bytes, servers: { server: 'ok' } }, { sha256: 'a', bytes: Uint8Array.of(4), servers: {} }] } });
      const rows = await s.blobMetadata(['b', 'missing', 'a', 'b']);
      expect(rows).toEqual([{ sha256: 'a', size: 1, servers: {} }, { sha256: 'b', size: 3, servers: { server: 'ok' } }]);
      rows[1]!.servers.server = 'pending';
      expect((await s.blobMetadata(['b']))[0]!.servers.server).toBe('ok');
      expect(await s.blobMetadata([])).toEqual([]);
      s.hooks.beforeComplete = () => { throw new Error('rollback metadata'); };
      await expect(s.commit({ blobs: { put: [{ sha256: 'b', bytes: Uint8Array.of(7), servers: {} }], del: ['a'] } })).rejects.toThrow('rollback metadata');
      expect(await s.blobMetadata(['a', 'b'])).toEqual([{ sha256: 'a', size: 1, servers: {} }, { sha256: 'b', size: 3, servers: { server: 'ok' } }]);
      s.hooks.beforeComplete = undefined;
      await s.commit({ blobs: { put: [{ sha256: 'b', bytes: Uint8Array.of(7), servers: { second: 'pending' } }], del: ['a'] } });
      expect(await s.blobMetadata(['a', 'b'])).toEqual([{ sha256: 'b', size: 1, servers: { second: 'pending' } }]);
      await s.commit({ blobs: { del: ['b'] } });
      expect(await s.blobMetadata(['a', 'b'])).toEqual([]);
      await s.close();
    });
  });
}
