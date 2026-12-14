import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { buildLedger } from '../model/ledger';
import type { FactContent } from './content';
import { CUT_RE, cutPosition, deviceItemId, EXACT_SHAPE_TYPES, type FieldVault, validateFactFields } from './fields';
import { FACT_TYPES, type FactType } from './types';

const DEV = 'aa'.repeat(32);
const OWNER = 'cc'.repeat(32);
const ADULT: FieldVault = { owner: OWNER, child: false };
const CHILD: FieldVault = { owner: OWNER, child: true };
const vf = (c: FactContent, vault: FieldVault = ADULT, createdAt = 1_700_000_000) => validateFactFields(c, vault, createdAt);
const ITEM = deviceItemId(DEV);
const BID = 'bb'.repeat(32);

function fact(type: FactContent['type'], op: FactContent['op'], set?: Record<string, unknown>, item = ITEM): FactContent {
  const c: FactContent = { v: 1, l: '1', type, item, op };
  if (set) c.set = set;
  return c;
}

describe('cuts', () => {
  it('accepts 0 and n:id, rejects the rest', () => {
    expect(CUT_RE.test('0')).toBe(true);
    expect(CUT_RE.test(`3:${BID}`)).toBe(true);
    for (const bad of ['', '00', `0:${BID}`, `03:${BID}`, `3:${BID.toUpperCase()}`, '3']) expect(CUT_RE.test(bad)).toBe(false);
    expect(cutPosition('0')).toBe(0);
    expect(cutPosition(`12:${BID}`)).toBe(12);
  });
});

describe('device facts', () => {
  const base = { device: DEV, label: "Sam's tablet", platform: 'android' };
  it('requires the deterministic item id', () => {
    expect(deviceItemId(DEV)).toMatch(/^[0-9a-f]{32}$/);
    expect(vf(fact('device', 'create', base))).toBe(true);
    expect(vf(fact('device', 'create', base, 'cc'.repeat(16)))).toBe(false);
  });
  it('checks create shape', () => {
    expect(vf(fact('device', 'create', { ...base, record_version: 3 }))).toBe(true);
    expect(vf(fact('device', 'create', { ...base, label: '' }))).toBe(false);
    expect(vf(fact('device', 'create', { ...base, extra: 1 }))).toBe(false);
    expect(vf(fact('device', 'create', { ...base, record_version: 0 }))).toBe(false);
  });
  it('accepts valid removals and refuses clearing or malformed ones', () => {
    expect(vf(fact('device', 'edit', { removal: { cut: `2:${BID}`, by: 'device' } }))).toBe(true);
    expect(vf(fact('device', 'edit', { removal: { cut: '0', by: 'identity', event: { kind: 4469 } } }))).toBe(true);
    expect(vf(fact('device', 'edit', { removal: null }))).toBe(false);
    expect(vf(fact('device', 'edit', { removal: { cut: 'x', by: 'device' } }))).toBe(false);
    expect(vf(fact('device', 'edit', { removal: { cut: '0', by: 'identity' } }))).toBe(false);
    expect(vf(fact('device', 'edit', { device: DEV }))).toBe(false);
    expect(vf(fact('device', 'edit', { record_version: 2 }))).toBe(false);
  });
});

describe('other typed facts', () => {
  it('family', () => {
    expect(vf(fact('family', 'create', { record: { kind: 4464 } }))).toBe(true);
    expect(vf(fact('family', 'create', { record: 'x' }))).toBe(false);
  });
  it('purge', () => {
    const own = 'dd'.repeat(16);
    expect(vf(fact('purge', 'create', { item: 'ee'.repeat(16), ids: [BID] }, own))).toBe(true);
    expect(vf(fact('purge', 'create', { item: own, ids: [BID] }, own))).toBe(false);
    expect(vf(fact('purge', 'create', { item: 'ee'.repeat(16), ids: [] }, own))).toBe(false);
    expect(vf(fact('purge', 'create', { item: 'ee'.repeat(16), ids: [BID, BID] }, own))).toBe(false);
  });
  it('batch and timestamp', () => {
    expect(vf(fact('batch', 'create', { batch: { kind: 4461 } }))).toBe(true);
    expect(vf(fact('batch', 'create', { batch: 1 }))).toBe(false);
    expect(vf(fact('timestamp', 'create', { batch: BID, ots: 'AAEC' }))).toBe(true);
    expect(vf(fact('timestamp', 'edit', { ots: 'AAEC' }))).toBe(true);
    expect(vf(fact('timestamp', 'create', { batch: BID, ots: '' }))).toBe(false);
  });
  it('vault.config', () => {
    expect(vf(fact('vault.config', 'create', { vault: 'ff'.repeat(16), roots: {}, tiers: {} }))).toBe(true);
    expect(vf(fact('vault.config', 'edit', { tiers: {} }))).toBe(true);
    expect(vf(fact('vault.config', 'create', { roots: {}, tiers: {} }))).toBe(false);
  });
  it('passes the types without shapes yet, and tombstones, ticks through', () => {
    expect(vf(fact('entry.concern', 'create', { anything: true }))).toBe(true);
    expect(vf(fact('child.policy', 'create', { anything: true }))).toBe(true);
    expect(vf(fact('entry', 'tombstone'))).toBe(true);
    expect(vf(fact('todo', 'tick'))).toBe(true);
  });
});

describe('tick and untick `at` (spec 06 §4 todo row)', () => {
  const at = (op: FactContent['op'], value: unknown, type: FactContent['type'] = 'todo'): FactContent => ({ ...fact(type, op), at: value as number });
  const CREATED = 1_700_000_000;
  it('accepts a whole number of seconds above zero, no later than created_at', () => {
    expect(vf(at('tick', 1_600_000_000), ADULT, CREATED)).toBe(true);
    expect(vf(at('untick', 1), ADULT, CREATED)).toBe(true);
    expect(vf(at('tick', CREATED), ADULT, CREATED)).toBe(true);
    expect(vf(fact('todo', 'tick'), ADULT, CREATED)).toBe(true); // `at` is optional
  });
  it('refuses zero, negatives, fractions, unsafe integers and a time after created_at', () => {
    for (const bad of [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity, CREATED + 1]) expect(vf(at('tick', bad), ADULT, CREATED)).toBe(false);
  });
  it('refuses `at` on any other op', () => {
    expect(vf(at('create', 5), ADULT, CREATED)).toBe(false);
    expect(vf(at('edit', 5), ADULT, CREATED)).toBe(false);
    expect(vf(at('tombstone', 5), ADULT, CREATED)).toBe(false);
    expect(vf({ ...fact('entry', 'create', { date: '2026-01-01', mode: 'write' }), at: 5 }, ADULT, CREATED)).toBe(false);
  });
});

describe('project `started_at` and `status_at` are advisory (spec 06 §4 project row)', () => {
  // The two keys carry a re-issued create's original times for the timeline. No op is refused because of them, whatever they hold, so
  // a build that knows them and one that does not (they are unknown keys there, 06 §3) accept exactly the same facts.
  const CREATED = 1_700_000_000;
  const proj = (op: 'create' | 'edit', extra: Record<string, unknown>): FactContent =>
    fact('project', op, op === 'create' ? { title: 'Bridge', owner: OWNER, status: 'done', deadline: { kind: 'none' }, ...extra } : extra, H32);
  const ok = (c: FactContent, vault: FieldVault = ADULT) => vf(c, vault, CREATED);
  const junk: unknown[] = [0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Infinity, CREATED + 1, '5', null, [], {}, true];
  it('stands on a create with good values, none, or values later than created_at or malformed', () => {
    expect(ok(proj('create', { started_at: 1_600_000_000, status_at: [{ status: 'done', at: 1_650_000_000 }] }))).toBe(true);
    expect(ok(proj('create', {}))).toBe(true);
    for (const v of junk) {
      expect(ok(proj('create', { started_at: v })), `started_at ${String(v)}`).toBe(true);
      expect(ok(proj('create', { status_at: v })), `status_at ${String(v)}`).toBe(true);
      expect(ok(proj('create', { status_at: [{ status: 'done', at: v }, v, { status: 'active', extra: 1 }] })), `status_at entry ${String(v)}`).toBe(true);
    }
    expect(ok(proj('create', { status_at: Array.from({ length: 101 }, () => ({ status: 'done', at: 5 })) }))).toBe(true);
  });
  it('stands on an edit, whatever it carries, and the status in it is still checked', () => {
    for (const v of junk) {
      expect(ok(proj('edit', { started_at: v })), `started_at ${String(v)}`).toBe(true);
      expect(ok(proj('edit', { status_at: v, status: 'done' })), `status_at ${String(v)}`).toBe(true);
    }
    expect(ok(proj('edit', { started_at: 5, status: 'finished' }))).toBe(false);
  });
  it('stands in a child\'s vault too (only `shared` is refused there)', () => {
    expect(ok(proj('create', { started_at: 5 }), CHILD)).toBe(true);
    expect(ok(proj('create', { started_at: 5, shared: true }), CHILD)).toBe(false);
  });
});

describe('limits that pass', () => {
  const base = { device: DEV, label: 'l', platform: 'p' };
  it('accepts values at the edges', () => {
    expect(vf(fact('device', 'create', { ...base, label: 'x'.repeat(64), platform: 'y'.repeat(32) }))).toBe(true);
    expect(vf(fact('device', 'create', { ...base, statement: {}, cosign: {} }))).toBe(true);
    expect(vf(fact('device', 'edit', { signer_only: true }))).toBe(true);
    expect(vf(fact('device', 'create', { ...base, record_version: Number.MAX_SAFE_INTEGER }))).toBe(true);
    const ids = Array.from({ length: 500 }, (_, i) => i.toString(16).padStart(64, '0'));
    expect(vf(fact('purge', 'create', { item: 'ee'.repeat(16), ids }, 'dd'.repeat(16)))).toBe(true);
    expect(vf(fact('timestamp', 'edit', { ots: 'A'.repeat(65536) }))).toBe(true);
    expect(vf(fact('timestamp', 'edit', { ots: 'AAA=' }))).toBe(true);
  });
  it('lets tombstone and untick of a to-do pass', () => {
    expect(vf(fact('todo', 'tombstone'))).toBe(true);
    expect(vf(fact('todo', 'untick'))).toBe(true);
  });
});

describe('malformed fields are rejected', () => {
  const base = { device: DEV, label: "Sam's tablet", platform: 'android' };
  const own = 'dd'.repeat(16);
  const goodIds = [BID];
  const goodPurge = { item: 'ee'.repeat(16), ids: goodIds };
  const cases: [string, FactContent][] = [
    ['device create: label of 65 chars', fact('device', 'create', { ...base, label: 'x'.repeat(65) })],
    ['device create: empty platform', fact('device', 'create', { ...base, platform: '' })],
    ['device create: platform of 33 chars', fact('device', 'create', { ...base, platform: 'y'.repeat(33) })],
    ['device create: record_version 1.5', fact('device', 'create', { ...base, record_version: 1.5 })],
    ['device create: record_version 2**53', fact('device', 'create', { ...base, record_version: 2 ** 53 })],
    ['device create: record_version "1"', fact('device', 'create', { ...base, record_version: '1' })],
    ['device create: statement "x"', fact('device', 'create', { ...base, statement: 'x' })],
    ['device create: cosign null', fact('device', 'create', { ...base, cosign: null })],
    ['device create: signer_only false', fact('device', 'create', { ...base, signer_only: false })],
    ['device edit: signer_only null', fact('device', 'edit', { signer_only: null })],
    ['device create: malformed removal', fact('device', 'create', { ...base, removal: { cut: 'x', by: 'device' } })],
    ['device create: removal null', fact('device', 'create', { ...base, removal: null })],
    ['device create: device not hex', fact('device', 'create', { ...base, device: 'zz'.repeat(32) })],
    ['device create: device missing', fact('device', 'create', { label: 'l', platform: 'p' })],
    ['device edit: label null', fact('device', 'edit', { label: null })],
    ['device edit: platform null', fact('device', 'edit', { platform: null })],
    ['device edit: statement null', fact('device', 'edit', { statement: null })],
    ['device edit: cosign null', fact('device', 'edit', { cosign: null })],
    ['device edit: unknown key', fact('device', 'edit', { extra: 1 })],
    ['removal: extra key', fact('device', 'edit', { removal: { cut: '0', by: 'device', extra: 1 } })],
    ['removal: by device with an event', fact('device', 'edit', { removal: { cut: '0', by: 'device', event: {} } })],
    ['removal: unknown by', fact('device', 'edit', { removal: { cut: '0', by: 'admin' } })],
    ['removal: numeric cut', fact('device', 'edit', { removal: { cut: 0, by: 'device' } })],
    ['removal: identity with event "x"', fact('device', 'edit', { removal: { cut: '0', by: 'identity', event: 'x' } })],
    ['purge: non-HEX32 item', fact('purge', 'create', { ...goodPurge, item: 'ee'.repeat(15) }, own)],
    ['purge: 501 ids', fact('purge', 'create', { ...goodPurge, ids: Array.from({ length: 501 }, (_, i) => i.toString(16).padStart(64, '0')) }, own)],
    ['purge: non-HEX64 id', fact('purge', 'create', { ...goodPurge, ids: ['zz'.repeat(32)] }, own)],
    ['purge: ids not an array', fact('purge', 'create', { ...goodPurge, ids: BID }, own)],
    ['purge: extra key', fact('purge', 'create', { ...goodPurge, extra: 1 }, own)],
    ['timestamp: invalid batch hex', fact('timestamp', 'create', { batch: 'zz'.repeat(32), ots: 'AAEC' })],
    ['timestamp: ots with a $', fact('timestamp', 'create', { batch: BID, ots: 'AA$C' })],
    ['timestamp: ots of 65537 chars', fact('timestamp', 'create', { batch: BID, ots: 'A'.repeat(65537) })],
    ['timestamp: ots of 65540 chars', fact('timestamp', 'create', { batch: BID, ots: 'A'.repeat(65540) })],
    ['timestamp: ots "A" (length not divisible by 4)', fact('timestamp', 'create', { batch: BID, ots: 'A' })],
    ['timestamp: edit carrying batch', fact('timestamp', 'edit', { batch: BID, ots: 'AAEC' })],
    ['timestamp: edit with empty ots', fact('timestamp', 'edit', { ots: '' })],
    ['vault.config: non-HEX32 vault', fact('vault.config', 'create', { vault: 'ff'.repeat(15), roots: {}, tiers: {} })],
    ['vault.config: extra key', fact('vault.config', 'create', { vault: 'ff'.repeat(16), roots: {}, tiers: {}, extra: 1 })],
    ['vault.config: roots "x"', fact('vault.config', 'create', { vault: 'ff'.repeat(16), roots: 'x', tiers: {} })],
    ['vault.config: edit carrying vault', fact('vault.config', 'edit', { vault: 'ff'.repeat(16) })],
    ['vault.config: edit with tiers "x"', fact('vault.config', 'edit', { tiers: 'x' })],
    ['family: extra key', fact('family', 'create', { record: {}, extra: 1 })],
    ['family: missing record', fact('family', 'create', {})],
    ['batch: extra key', fact('batch', 'create', { batch: {}, extra: 1 })],
    ['batch: missing batch', fact('batch', 'create', {})],
  ];
  it.each(cases)('%s', (_name, c) => {
    expect(vf(c)).toBe(false);
  });
});

describe('unknown keys (spec 06 §3)', () => {
  const valid: Record<string, FactContent> = {
    connection: fact('connection', 'create', { label: 'Reader', service: { kind: 'device', provider: 'llama-cpp', endpoint: 'https://localhost/v1' } }),
    device: fact('device', 'create', { device: DEV, label: 'l', platform: 'p' }),
    'device.session': fact('device.session', 'create', { session: 'bb'.repeat(32) }, ITEM),
    batch: fact('batch', 'create', { batch: { kind: 4461 } }),
    timestamp: fact('timestamp', 'create', { batch: BID, ots: 'AAEC' }),
    family: fact('family', 'create', { record: { kind: 4464 } }),
    'vault.config': fact('vault.config', 'create', { vault: 'ff'.repeat(16), roots: {}, tiers: {} }),
    purge: fact('purge', 'create', { item: 'ee'.repeat(16), ids: [BID] }, 'dd'.repeat(16)),
    portfolio: fact('portfolio', 'create', { title: 'T', date_from: '2026-01-01', date_to: '2026-12-31', items: ['ab'.repeat(16)] }, 'dd'.repeat(16)),
    'cal.share': fact('cal.share', 'create', { calendar: 'cd'.repeat(16), sk: '11'.repeat(32), keys: { '1': '22'.repeat(32) }, n: 1, relays: ['wss://relay.example'], state: 'on', publisher: DEV }),
  };
  it('the security types have exact shapes: an unknown key refuses the fact', () => {
    expect([...EXACT_SHAPE_TYPES].sort()).toEqual(Object.keys(valid).sort());
    for (const [type, c] of Object.entries(valid)) {
      expect(vf(c), type).toBe(true);
      expect(vf({ ...c, set: { ...c.set, later: 1 } }), type).toBe(false);
    }
  });
  it('every other type ignores unknown keys', () => {
    const others = (Object.keys(FACT_TYPES) as FactType[]).filter((t) => !EXACT_SHAPE_TYPES.has(t));
    expect(others.length).toBeGreaterThan(0);
    for (const type of others) {
      const c = type in VALID_CREATE ? fact(type, 'create', { ...VALID_CREATE[type], later: 1 }) : fact(type, 'create', { later: 1 });
      expect(vf(c), type).toBe(true);
    }
  });
});

// ---- Portfolio (spec 06 §4 portfolio row, 10 §3): an exact shape ----

describe('portfolio exact shape (06 §4, 10 §3)', () => {
  const A = 'ab'.repeat(16);
  const B = 'cd'.repeat(16);
  const C = 'ef'.repeat(16);
  const good = { title: 'Spring term', date_from: '2026-01-05', date_to: '2026-04-02', items: [A, B] };
  const mkP = (op: 'create' | 'edit', set: Record<string, unknown>) => fact('portfolio', op, set, C);
  const ok = (set: Record<string, unknown>, op: 'create' | 'edit' = 'create', vault: FieldVault = ADULT) => vf(mkP(op, set), vault);

  it('accepts the minimal and the full shape, for an adult and a child', () => {
    expect(ok(good)).toBe(true);
    expect(ok(good, 'create', CHILD)).toBe(true);
    const full = { ...good, notes: { overall: 'o'.repeat(4000), items: { [A]: 'n'.repeat(2000) } }, include_media: { [A]: true, [B]: false } };
    expect(ok(full)).toBe(true);
    expect(ok({ ...good, notes: {}, include_media: {} })).toBe(true);
    expect(ok({ ...good, notes: { overall: '' } })).toBe(true);
    expect(ok({ ...good, date_to: good.date_from })).toBe(true);
    expect(ok({ ...good, items: [] })).toBe(true);
  });
  it('limits sit at the edge: 200-character title, 500 items', () => {
    expect(ok({ ...good, title: 'x'.repeat(200) })).toBe(true);
    const ids = Array.from({ length: 501 }, (_, i) => i.toString(16).padStart(32, '0'));
    expect(ok({ ...good, items: ids.slice(0, 500) })).toBe(true);
    expect(ok({ ...good, items: ids })).toBe(false);
  });
  const refused: [string, Record<string, unknown>][] = [
    ['an unknown key', { ...good, extra: 1 }],
    ['a missing title', { ...good, title: undefined }],
    ['a missing date_from', { ...good, date_from: undefined }],
    ['a missing date_to', { ...good, date_to: undefined }],
    ['missing items', { ...good, items: undefined }],
    ['an empty title', { ...good, title: '' }],
    ['a 201-character title', { ...good, title: 'x'.repeat(201) }],
    ['a date that is not on the calendar', { ...good, date_to: '2026-02-30' }],
    ['year 0000', { ...good, date_from: '0000-01-01' }],
    ['a date in the wrong form', { ...good, date_from: '2026-1-5' }],
    ['dates backwards', { ...good, date_from: '2026-04-03', date_to: '2026-04-02' }],
    ['items that is not a list', { ...good, items: A }],
    ['an item that is not an id', { ...good, items: [A, 'nope'] }],
    ['an uppercase id', { ...good, items: [A.toUpperCase()] }],
    ['a repeated item', { ...good, items: [A, A] }],
    ['null in a create', { ...good, notes: null }],
    ['notes that is not an object', { ...good, notes: 'x' }],
    ['notes with an unknown key', { ...good, notes: { overall: 'x', extra: 'y' } }],
    ['an overall note over 4,000', { ...good, notes: { overall: 'o'.repeat(4001) } }],
    ['an item note over 2,000', { ...good, notes: { items: { [A]: 'n'.repeat(2001) } } }],
    ['an item note that is not text', { ...good, notes: { items: { [A]: 7 } } }],
    ['a note for an item not in the list', { ...good, notes: { items: { [C]: 'x' } } }],
    ['a note key that is not an id', { ...good, notes: { items: { nope: 'x' } } }],
    ['include_media that is not a map', { ...good, include_media: [A] }],
    ['include_media with a non-boolean', { ...good, include_media: { [A]: 'yes' } }],
    ['include_media for an item not in the list', { ...good, include_media: { [C]: true } }],
  ];
  it.each(refused)('refuses %s', (_name, set) => {
    const s = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined));
    expect(ok(s)).toBe(false);
  });
  it('an edit holds only changed keys, each checked by the same shape', () => {
    expect(ok({}, 'edit')).toBe(true);
    expect(ok({ title: 'New' }, 'edit')).toBe(true);
    expect(ok({ notes: null, include_media: null }, 'edit')).toBe(true);
    expect(ok({ items: [B, A], notes: { items: { [B]: 'x' } }, include_media: { [A]: true } }, 'edit')).toBe(true);
    expect(ok({ title: null }, 'edit')).toBe(false);
    expect(ok({ items: null }, 'edit')).toBe(false);
    expect(ok({ date_from: '2026-05-01', date_to: '2026-04-01' }, 'edit')).toBe(false);
    expect(ok({ items: [A], notes: { items: { [B]: 'x' } } }, 'edit')).toBe(false);
    expect(ok({ extra: 1 }, 'edit')).toBe(false);
    expect(ok({ title: '' }, 'edit')).toBe(false);
  });
  it('a tombstone needs no fields', () => {
    expect(vf(fact('portfolio', 'tombstone', undefined, C))).toBe(true);
  });
});

// ---- Feature field shapes (spec 06 §4; spec 16 row "Feature field shapes") ----

const H32 = 'ab'.repeat(16);
const H64 = 'cd'.repeat(32);
const photo = (extra: Record<string, unknown> = {}) => ({ media_id: H32, type: 'photo', mime: 'image/jpeg', size: 10, sha256: H64, key: H64, ...extra });
const video = (extra: Record<string, unknown> = {}) => photo({ type: 'video', mime: 'video/mp4', ...extra });
const audio = (extra: Record<string, unknown> = {}) => photo({ type: 'audio', mime: 'audio/ogg', ...extra });

const VALID_CREATE: Partial<Record<FactType, Record<string, unknown>>> = {
  entry: { date: '2026-02-28', mode: 'write' },
  project: { title: 'Bridge', owner: OWNER, status: 'active', deadline: { kind: 'none' } },
  todo: { title: 'Buy glue', owner: OWNER, deadline: { kind: 'none' } },
  settings: { style: 'captain' },
  'cal.event': { summary: 'Trip', start: { date: '2026-10-18' }, status: 'confirmed', audience: H32 },
  'cal.override': { event_id: H32, recurrence_id: '2026-10-18' },
  'cal.calendar': { name: 'Swimming', audience: H32 },
  habit: { title: 'Push-ups', owner: OWNER, per_week: 7, status: 'active' },
  'habit.check': { habit_id: H32, date: '2023-02-28' },
  'plan.block': { date: '2023-02-28', kind: 'habit', ref_id: H32, order: 1000 },
};

const mk = (type: FactType, op: 'create' | 'edit', set: Record<string, unknown>) => fact(type, op, set, H32);
/** A valid create of `type` with `over` merged in; a key set to undefined is dropped. */
const create = (type: FactType, over: Record<string, unknown> = {}) => {
  const set = { ...VALID_CREATE[type], ...over };
  for (const k of Object.keys(set)) if (set[k] === undefined) delete set[k];
  return mk(type, 'create', set);
};
const edit = (type: FactType, set: Record<string, unknown>) => mk(type, 'edit', set);

describe('feature field shapes: valid creates and edits (06 §4)', () => {
  const full: Record<string, [Record<string, unknown>, Record<string, unknown>]> = {
    entry: [
      {
        text: 'x'.repeat(100000),
        turns: [{ from: 'fathom', text: 'q', node: 'n1' }, { from: 'ai', text: '' }, { from: 'person', text: 'a'.repeat(10000), extra: 1 }],
        title: 'T',
        summary: 's'.repeat(2000),
        media: [photo({ width: 3, height: 4 }), video({ poster: photo({ media_id: 'ef'.repeat(16) }), duration_s: 0, transcript: 't' }), audio({ transcript: 'x'.repeat(100000), extra: true })],
        project_ids: [H32],
        event_ids: [H32, H32],
      },
      { text: 'edited', title: null, summary: null, media: null, turns: null, project_ids: [], date: '2024-02-29' },
    ],
    project: [
      { description: 'd', shared: true, deadline: { kind: 'hard', date: '2026-12-31', time: '23:59', tz: 'Europe/London' } },
      { status: 'done', description: null, shared: null, deadline: { kind: 'soft', date: '2026-01-01' }, title: 'x'.repeat(120) },
    ],
    todo: [{ notes: 'n', project_id: H32, deadline: { kind: 'soft', date: '2026-06-01', time: '00:00' } }, { notes: null, project_id: null, title: 'x'.repeat(200) }],
    settings: [{}, { style: 'worklog' }],
  };
  for (const type of ['entry', 'project', 'todo', 'settings'] as const) {
    it(`${type}: minimal and full creates, and an edit, are valid`, () => {
      expect(vf(create(type))).toBe(true);
      expect(vf(create(type, { ...full[type]![0], unknown_key: [1] }))).toBe(true);
      expect(vf(edit(type, full[type]![1]))).toBe(true);
      expect(vf(edit(type, {}))).toBe(true);
    });
  }
  it('an edit may repeat the vault owner, and only that', () => {
    expect(vf(edit('project', { owner: OWNER }))).toBe(true);
    expect(vf(edit('todo', { owner: OWNER, title: 'y' }))).toBe(true);
  });
  it('a create may use every enum value', () => {
    for (const mode of ['write', 'guided_tree', 'guided_ai']) expect(vf(create('entry', { mode }))).toBe(true);
    for (const status of ['active', 'done', 'archived']) expect(vf(create('project', { status }))).toBe(true);
    for (const style of ['captain', 'journal', 'worklog']) expect(vf(create('settings', { style }))).toBe(true);
  });
  it('the 20 media references (10 photos) and 200 turns and 50 ids sit at the limit', () => {
    const media = [...Array.from({ length: 10 }, () => photo()), ...Array.from({ length: 10 }, () => audio())];
    expect(vf(create('entry', { media }))).toBe(true);
    expect(vf(create('entry', { turns: Array.from({ length: 200 }, () => ({ from: 'person', text: 't', node: 'n'.repeat(200) })) }))).toBe(true);
    expect(vf(create('entry', { project_ids: Array.from({ length: 50 }, () => H32), event_ids: Array.from({ length: 50 }, () => H32) }))).toBe(true);
  });
});

describe('feature field shapes: refusals (06 §4)', () => {
  const tooMany = (n: number, f: () => unknown) => Array.from({ length: n }, f);
  const refusedCreates: [string, FactContent][] = [
    // missing required keys
    ...Object.entries({ entry: ['date', 'mode'], project: ['title', 'owner', 'status', 'deadline'], todo: ['title', 'owner', 'deadline'], settings: ['style'] }).flatMap(
      ([type, keys]) => keys.map((k): [string, FactContent] => [`${type}: create without ${k}`, create(type as FactType, { [k]: undefined })]),
    ),
    // null on a create, required or optional
    ['entry: null date', create('entry', { date: null })],
    ['entry: null on an optional key in a create', create('entry', { text: null })],
    // entry
    ['entry: bad date', create('entry', { date: '2026-2-28' })],
    ['entry: date not on the calendar', create('entry', { date: '2026-02-30' })],
    ['entry: date not a leap day', create('entry', { date: '2026-02-29' })],
    ['entry: month 13', create('entry', { date: '2026-13-01' })],
    ['entry: year 0000 (the calendar starts at 0001)', create('entry', { date: '0000-01-01' })],
    ['todo: deadline in year 0000', create('todo', { deadline: { kind: 'hard', date: '0000-12-31' } })],
    ['entry: date with a time', create('entry', { date: '2026-02-28T00:00' })],
    ['entry: unknown mode', create('entry', { mode: 'voice' })],
    ['entry: text too long', create('entry', { text: 'x'.repeat(100001) })],
    ['entry: text not a string', create('entry', { text: 5 })],
    ['entry: empty title', create('entry', { title: '' })],
    ['entry: title over 80', create('entry', { title: 'x'.repeat(81) })],
    ['entry: summary over 2000', create('entry', { summary: 'x'.repeat(2001) })],
    ['entry: turns not an array', create('entry', { turns: {} })],
    ['entry: 201 turns', create('entry', { turns: tooMany(201, () => ({ from: 'person', text: 't' })) })],
    ['entry: turn from someone else', create('entry', { turns: [{ from: 'dad', text: 't' }] })],
    ['entry: turn text over 10000', create('entry', { turns: [{ from: 'ai', text: 'x'.repeat(10001) }] })],
    ['entry: turn without text', create('entry', { turns: [{ from: 'ai' }] })],
    ['entry: turn node over 200', create('entry', { turns: [{ from: 'ai', text: 't', node: 'x'.repeat(201) }] })],
    ['entry: turn not an object', create('entry', { turns: ['hi'] })],
    ['entry: 21 media', create('entry', { media: tooMany(21, () => audio()) })],
    ['entry: 11 photos', create('entry', { media: tooMany(11, () => photo()) })],
    ['entry: 51 project ids', create('entry', { project_ids: tooMany(51, () => H32) })],
    ['entry: project id upper case', create('entry', { project_ids: [H32.toUpperCase()] })],
    ['entry: event id too short', create('entry', { event_ids: ['ab'] })],
    ['entry: event ids not an array', create('entry', { event_ids: H32 })],
    // media reference
    ['media: id not hex32', create('entry', { media: [photo({ media_id: 'm1' })] })],
    ['media: unknown type', create('entry', { media: [photo({ type: 'gif' })] })],
    ['media: mime over 100', create('entry', { media: [photo({ mime: 'x'.repeat(101) })] })],
    ['media: mime missing', create('entry', { media: [photo({ mime: undefined })] })],
    ['media: size zero', create('entry', { media: [photo({ size: 0 })] })],
    ['media: size fractional', create('entry', { media: [photo({ size: 1.5 })] })],
    ['media: sha256 short', create('entry', { media: [photo({ sha256: 'cd'.repeat(31) })] })],
    ['media: sha256 upper case', create('entry', { media: [photo({ sha256: H64.toUpperCase() })] })],
    ['media: key missing', create('entry', { media: [photo({ key: undefined })] })],
    ['media: key short', create('entry', { media: [photo({ key: H32 })] })],
    ['media: width zero', create('entry', { media: [photo({ width: 0 })] })],
    ['media: height fractional', create('entry', { media: [photo({ height: 2.5 })] })],
    ['media: negative duration', create('entry', { media: [audio({ duration_s: -1 })] })],
    ['media: duration not a number', create('entry', { media: [audio({ duration_s: '3' })] })],
    ['media: null optional key', create('entry', { media: [photo({ width: null })] })],
    ['media: poster on a photo', create('entry', { media: [photo({ poster: photo() })] })],
    ['media: poster on audio', create('entry', { media: [audio({ poster: photo() })] })],
    ['media: poster that is a video', create('entry', { media: [video({ poster: video() })] })],
    ['media: poster with a poster', create('entry', { media: [video({ poster: photo({ poster: photo() }) })] })],
    ['media: invalid poster', create('entry', { media: [video({ poster: photo({ size: 0 }) })] })],
    ['media: transcript on a photo', create('entry', { media: [photo({ transcript: 't' })] })],
    ['media: transcript over 100000', create('entry', { media: [audio({ transcript: 'x'.repeat(100001) })] })],
    ['media: not an object', create('entry', { media: ['x'] })],
    ['media: not an array', create('entry', { media: photo() })],
    // project
    ['project: empty title', create('project', { title: '' })],
    ['project: title over 120', create('project', { title: 'x'.repeat(121) })],
    ['project: unknown status', create('project', { status: 'paused' })],
    ['project: description over 10000', create('project', { description: 'x'.repeat(10001) })],
    ['project: shared not boolean', create('project', { shared: 'yes' })],
    ['project: owner is someone else', create('project', { owner: 'dd'.repeat(32) })],
    ['project: owner not hex', create('project', { owner: 'sam' })],
    // todo
    ['todo: empty title', create('todo', { title: '' })],
    ['todo: title over 200', create('todo', { title: 'x'.repeat(201) })],
    ['todo: notes over 10000', create('todo', { notes: 'x'.repeat(10001) })],
    ['todo: project id not hex32', create('todo', { project_id: 'p1' })],
    ['todo: owner is someone else', create('todo', { owner: 'dd'.repeat(32) })],
    // deadline
    ['deadline: not an object', create('todo', { deadline: 'none' })],
    ['deadline: unknown kind', create('todo', { deadline: { kind: 'firm', date: '2026-01-01' } })],
    ['deadline: hard without a date', create('todo', { deadline: { kind: 'hard' } })],
    ['deadline: bad date', create('todo', { deadline: { kind: 'soft', date: '01/02/2026' } })],
    ['deadline: bad time', create('todo', { deadline: { kind: 'soft', date: '2026-01-01', time: '24:00' } })],
    ['deadline: time without a colon', create('todo', { deadline: { kind: 'soft', date: '2026-01-01', time: '0900' } })],
    ['deadline: time with seconds', create('todo', { deadline: { kind: 'soft', date: '2026-01-01', time: '09:00:00' } })],
    ['deadline: empty tz', create('todo', { deadline: { kind: 'hard', date: '2026-01-01', tz: '' } })],
    ['deadline: tz over 64', create('todo', { deadline: { kind: 'hard', date: '2026-01-01', tz: 'A'.repeat(65) } })],
    ['deadline: tz with spaces', create('todo', { deadline: { kind: 'hard', date: '2026-01-01', tz: 'Not A Zone' } })],
    ['deadline: null time', create('todo', { deadline: { kind: 'hard', date: '2026-01-01', time: null } })],
    // settings
    ['settings: unknown style', create('settings', { style: 'diary' })],
  ];
  it.each(refusedCreates)('%s', (_name, c) => {
    expect(vf(c)).toBe(false);
  });

  const refusedEdits: [string, FactContent][] = [
    ['entry edit: null date', edit('entry', { date: null })],
    ['entry edit: null mode', edit('entry', { mode: null })],
    ['entry edit: bad mode', edit('entry', { mode: 'x' })],
    ['entry edit: bad title', edit('entry', { title: '' })],
    ['entry edit: bad media', edit('entry', { media: [photo({ size: -1 })] })],
    ['project edit: null title', edit('project', { title: null })],
    ['project edit: null owner', edit('project', { owner: null })],
    ['project edit: owner changed', edit('project', { owner: 'dd'.repeat(32) })],
    ['project edit: null status', edit('project', { status: null })],
    ['project edit: null deadline', edit('project', { deadline: null })],
    ['project edit: bad status', edit('project', { status: 'x' })],
    ['project edit: bad shared', edit('project', { shared: 1 })],
    ['todo edit: null title', edit('todo', { title: null })],
    ['todo edit: null deadline', edit('todo', { deadline: null })],
    ['todo edit: owner changed', edit('todo', { owner: 'dd'.repeat(32) })],
    ['todo edit: bad deadline', edit('todo', { deadline: { kind: 'hard' } })],
    ['todo edit: bad project id', edit('todo', { project_id: 'x' })],
    ['settings edit: null style', edit('settings', { style: null })],
    ['settings edit: bad style', edit('settings', { style: 'x' })],
  ];
  it.each(refusedEdits)('%s', (_name, c) => {
    expect(vf(c)).toBe(false);
  });

  it('shared is refused in a child\'s vault, whatever its value, and fine in an adult\'s (08 §2)', () => {
    for (const shared of [true, false, null]) {
      expect(vf(create('project', { shared }), CHILD), String(shared)).toBe(false);
      expect(vf(edit('project', { shared }), CHILD), String(shared)).toBe(false);
    }
    expect(vf(create('project'), CHILD)).toBe(true);
    expect(vf(edit('project', { title: 'x' }), CHILD)).toBe(true);
    expect(vf(create('project', { shared: true }), ADULT)).toBe(true);
    // shared only means something on a project.
    expect(vf(create('todo', { shared: true }), CHILD)).toBe(true);
  });

  it('owner is checked against the vault the fact sits in', () => {
    expect(vf(create('project'), { owner: 'dd'.repeat(32), child: false })).toBe(false);
    expect(vf(create('project'), { owner: OWNER, child: true })).toBe(true);
  });
});

describe('feature field shapes through buildLedger (06 §4, 08 §2)', () => {
  const ITEM = '30'.repeat(16);
  const stat = (l: ReturnType<typeof buildLedger>, id: string) => l.status.get(id);
  const BAD = { kind: 'refused', reason: 'bad-fields' };

  it('a valid create and edit of each type fold; a bad one is refused and does not fold', () => {
    const s = scenario();
    s.standardFamily();
    const mum = s.fx.people.mum.pubkey;
    const f = (item: string, type: 'entry' | 'project' | 'todo' | 'settings', op: 'create' | 'edit', set: Record<string, unknown>) =>
      s.fact('mumPhone', 'mum', 'private', { type, item, op, set });
    const good = [
      f('31'.repeat(16), 'entry', 'create', { date: '2026-03-01', mode: 'guided_tree', text: 'hi' }),
      f('31'.repeat(16), 'entry', 'edit', { text: 'hi again', title: null }),
      f('32'.repeat(16), 'project', 'create', { title: 'Bridge', owner: mum, status: 'active', deadline: { kind: 'none' } }),
      f('32'.repeat(16), 'project', 'edit', { status: 'done' }),
      f('33'.repeat(16), 'todo', 'create', { title: 'Glue', owner: mum, deadline: { kind: 'hard', date: '2026-04-01', time: '09:30', tz: 'Europe/London' } }),
      f('33'.repeat(16), 'todo', 'edit', { notes: 'n', project_id: '32'.repeat(16) }),
      f('34'.repeat(16), 'settings', 'create', { style: 'journal' }),
      f('34'.repeat(16), 'settings', 'edit', { style: 'worklog' }),
    ];
    const bad = [
      f('35'.repeat(16), 'entry', 'create', { date: '2026-03-01' }),
      f('35'.repeat(16), 'entry', 'edit', { mode: null }),
      f('36'.repeat(16), 'project', 'create', { title: 'P', owner: mum, status: 'paused', deadline: { kind: 'none' } }),
      f('36'.repeat(16), 'project', 'edit', { owner: s.fx.people.dad.pubkey }),
      f('37'.repeat(16), 'todo', 'create', { title: 'T', owner: s.fx.people.dad.pubkey, deadline: { kind: 'none' } }),
      f('37'.repeat(16), 'todo', 'edit', { deadline: null }),
      f('38'.repeat(16), 'settings', 'create', { style: 'x' }),
      f('38'.repeat(16), 'settings', 'edit', { style: null }),
    ];
    const l = buildLedger(s.input());
    for (const e of good) expect(stat(l, e.id), e.id).toEqual({ kind: 'accepted' });
    for (const e of bad) {
      expect(stat(l, e.id), e.id).toEqual(BAD);
      expect(l.facts.has(e.id)).toBe(false);
    }
  });

  it('an unknown key is ignored and the fact folds', () => {
    const s = scenario();
    s.standardFamily();
    const e = s.fact('mumPhone', 'mum', 'private', { type: 'settings', item: ITEM, op: 'create', set: { style: 'captain', future: { a: 1 } } });
    expect(stat(buildLedger(s.input()), e.id)).toEqual({ kind: 'accepted' });
  });

  it('shared is refused in a child\'s vault and accepted in an adult\'s (08 §2)', () => {
    const s = scenario();
    s.standardFamily();
    const sam = s.fx.people.sam.pubkey;
    const mum = s.fx.people.mum.pubkey;
    const proj = (owner: string) => ({ title: 'P', owner, status: 'active', deadline: { kind: 'none' } });
    // A guardian writes the child's project (06 §4 project row); `shared` there is refused.
    const childShared = s.fact('mumPhone', 'sam', 'own', { type: 'project', item: '39'.repeat(16), op: 'create', set: { ...proj(sam), shared: true } });
    const childPlain = s.fact('mumPhone', 'sam', 'own', { type: 'project', item: '3a'.repeat(16), op: 'create', set: proj(sam) });
    const childEdit = s.fact('samPhone', 'sam', 'own', { type: 'project', item: '3a'.repeat(16), op: 'edit', set: { shared: true } });
    const adultShared = s.fact('mumPhone', 'mum', 'private', { type: 'project', item: '3b'.repeat(16), op: 'create', set: { ...proj(mum), shared: true } });
    const l = buildLedger(s.input());
    expect(stat(l, childShared.id)).toEqual(BAD);
    expect(stat(l, childPlain.id)).toEqual({ kind: 'accepted' });
    expect(stat(l, childEdit.id)).toEqual(BAD);
    expect(stat(l, adultShared.id)).toEqual({ kind: 'accepted' });
  });

  it('owner must be the vault owner: a guardian writing a child\'s to-do puts the child as owner', () => {
    const s = scenario();
    s.standardFamily();
    const sam = s.fx.people.sam.pubkey;
    const mum = s.fx.people.mum.pubkey;
    const todo = (owner: string) => ({ title: 'T', owner, deadline: { kind: 'none' } });
    const ok = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: '3c'.repeat(16), op: 'create', set: todo(sam) });
    const wrong = s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: '3d'.repeat(16), op: 'create', set: todo(mum) });
    const l = buildLedger(s.input());
    expect(stat(l, ok.id)).toEqual({ kind: 'accepted' });
    expect(stat(l, wrong.id)).toEqual(BAD);
  });
});
