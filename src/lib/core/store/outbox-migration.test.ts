import { describe, expect, it } from 'vitest';
import { memoryStore } from './memory';
import { planOutboxV2, readStoreSchema } from './outbox-migration';
import { META, outboxKeyOf, SCHEMA_VERSION, type OutboxRow } from './store';

const hash = 'ab'.repeat(32);
const legacy = (type: OutboxRow['type'] = 'event'): OutboxRow => ({ id: hash, type, ref: hash, createdAt: 7, relays: { 'wss://r': { state: 'ok', attempts: 3, nextAt: null, note: 'duplicate: held' } }, ...(type === 'event' ? { needs: ['cd'.repeat(32)] } : {}) });
const canonical = (row = legacy()): OutboxRow => ({ ...row, id: outboxKeyOf(row) });

describe('schema v2 typed outbox migration', () => {
  it('preserves receipts and needs, separates equal event/blob references, and is idempotent', async () => {
    const a = legacy(), b = canonical(legacy('blob'));
    const before = JSON.stringify([a, b]);
    const s = memoryStore();
    await s.commit({ outbox: { put: [a, b] }, meta: { [META.schema]: '1', [META.counter]: '42' } });
    const write = planOutboxV2('1', await s.outbox());
    expect(write).toEqual({ outbox: { del: [hash], put: [canonical(a)] }, meta: { [META.schema]: String(SCHEMA_VERSION) } });
    await s.commit(write);
    expect(await s.outbox()).toEqual([b, canonical(a)]);
    expect(await s.meta(META.counter)).toBe('42');
    expect(planOutboxV2(await s.meta(META.schema), await s.outbox())).toEqual({});
    expect(JSON.stringify([a, b])).toBe(before);
    write.outbox!.put![0]!.needs!.push('ef'.repeat(32));
    write.outbox!.put![0]!.relays['wss://r']!.attempts++;
    expect(a).toEqual(legacy());
    expect(await s.outbox()).toEqual([b, canonical(a)]);
  });

  it('preserves legacy negative/fractional local timestamps without treating them as validity', async () => {
    const row = legacy();
    row.createdAt = -100.25;
    row.relays['wss://r']!.nextAt = -20.5;
    const s = memoryStore();
    await s.commit({ outbox: { put: [row] }, meta: { [META.schema]: '1' } });
    await s.commit(planOutboxV2('1', await s.outbox()));
    expect(await s.outbox()).toEqual([{ ...row, id: outboxKeyOf(row) }]);
    expect(planOutboxV2('2', await s.outbox())).toEqual({ meta: { [META.schema]: String(SCHEMA_VERSION) } });
    expect(() => planOutboxV2('1', [{ ...row, createdAt: Infinity }])).toThrow();
    expect(() => planOutboxV2('1', [{ ...row, relays: { r: { state: 'pending', attempts: 0, nextAt: NaN } } }])).toThrow();
    expect(() => planOutboxV2('1', [{ ...row, relays: { r: { state: 'pending', attempts: -1, nextAt: null } } }])).toThrow();
  });

  it('deduplicates identical aliases independent of object insertion order', () => {
    const a = legacy();
    const b = { relays: { 'wss://r': { note: 'duplicate: held', nextAt: null, attempts: 3, state: 'ok' as const } }, needs: a.needs, createdAt: a.createdAt, ref: hash, type: a.type, id: outboxKeyOf(a) };
    expect(planOutboxV2('1', [a, b])).toEqual({ outbox: { del: [hash] }, meta: { [META.schema]: String(SCHEMA_VERSION) } });
  });

  it.each(['ack', 'retry', 'needs', 'created', 'extra'] as const)('refuses conflicting %s rather than guessing which alias wins', (change) => {
    const a = legacy(), b = canonical();
    if (change === 'ack') b.relays['wss://r']!.state = 'refused';
    if (change === 'retry') b.relays['wss://r']!.nextAt = 100;
    if (change === 'needs') b.needs = [];
    if (change === 'created') b.createdAt++;
    if (change === 'extra') Object.assign(b, { future: 'preserve me' });
    const rows = [a, b];
    const snapshot = JSON.stringify(rows);
    expect(() => planOutboxV2('1', rows)).toThrow(/conflicting outbox aliases/);
    expect(JSON.stringify(rows)).toBe(snapshot);
  });

  it.each([null, '0', '1'])('initializes supported legacy schema %s even for an empty queue', (schema) => {
    expect(planOutboxV2(schema, [])).toEqual({ meta: { [META.schema]: String(SCHEMA_VERSION) } });
  });

  it.each(['x', '-1', '', '9999999999', 1, undefined])('refuses corrupt schema %s', (schema) => {
    expect(() => readStoreSchema(schema)).toThrow(/corrupt schema/);
  });

  it('refuses higher schema and malformed/current noncanonical rows before writes', () => {
    expect(() => planOutboxV2(String(SCHEMA_VERSION + 1), [legacy()])).toThrow(/schema version 4.*update Fathom/);
    expect(() => planOutboxV2('2', [legacy()])).toThrow(/invalid metadata/);
    for (const row of [null, { ...legacy(), ref: 'bad' }, { ...legacy(), id: `blob:${hash}` }, { ...legacy(), createdAt: NaN }, { ...legacy(), needs: ['bad'] }, { ...legacy(), relays: { r: { state: 'unknown', attempts: 0, nextAt: null } } }, { ...legacy(), future: undefined }]) {
      expect(() => planOutboxV2('1', [row])).toThrow();
    }
  });

  it('copies unknown JSON metadata instead of dropping it and refuses cyclic values', () => {
    const extra = { future: { values: [1, 'kept'] } };
    const planned = planOutboxV2('1', [{ ...legacy(), ...extra }]);
    expect(planned.outbox?.put?.[0]).toMatchObject(extra);
    extra.future.values.push('later');
    expect(planned.outbox?.put?.[0]).toMatchObject({ future: { values: [1, 'kept'] } });
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    expect(() => planOutboxV2('1', [{ ...legacy(), cyclic }])).toThrow(/invalid metadata/);
  });

  it('rolls back queue and logical schema together after applied writes fail, then retries', async () => {
    const s = memoryStore();
    await s.commit({ outbox: { put: [legacy()] }, meta: { [META.schema]: '1' } });
    const write = planOutboxV2('1', await s.outbox());
    s.hooks.beforeComplete = () => { throw new Error('interrupted migration'); };
    await expect(s.commit(write)).rejects.toThrow('interrupted');
    expect(await s.outbox()).toEqual([legacy()]);
    expect(await s.meta(META.schema)).toBe('1');
    s.hooks.beforeComplete = undefined;
    await s.commit(planOutboxV2('1', await s.outbox()));
    expect(await s.outbox()).toEqual([canonical()]);
    expect(await s.meta(META.schema)).toBe(String(SCHEMA_VERSION));
  });
});
