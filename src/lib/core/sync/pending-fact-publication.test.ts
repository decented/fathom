import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, expect, it, vi } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { sealedMeta } from '../../../../test/sealed-meta';
import { browserEndpointCodec } from '../../platform/browser/sync-endpoint';
import { fromHex, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactTags } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { rootKeyName } from '../keys/keyring';
import { rootFingerprint } from '../keys/vault';
import { fixedClock, inProcessLocks, insecureSeededRng, memoryKeyStore } from '../ports';
import { openFathom, SESSION_COMMIT, type Fathom } from '../session';
import { memoryStore } from '../store/memory';
import { META, outboxKeyOf, type EventRow } from '../store/store';

const NOW = 1_800_000_000, ITEM = 'a7'.repeat(16), RELAY = 'wss://relay.example';
const closing: Fathom[] = [];
afterEach(async () => { for (const f of closing.splice(0).reverse()) await f.close(); });
function rowOf(event: VerifiedEvent): EventRow {
  const tags = readFactTags(event);
  return { id: event.id, wire: wireJson(event), kind: event.kind, author: event.pubkey,
    v: tags?.tierId ?? null, c: tags?.counter ?? null, authored: false, storedAt: NOW };
}
async function pending(kind: 'owner-entry' | 'child-todo' | ((s: ReturnType<typeof scenario>) => VerifiedEvent) = 'owner-entry') {
  const s = scenario(); s.standardFamily();
  s.fact('mumPhone', 'mum', 'family', { type: 'family', item: s.fx.familyId, op: 'create', set: { record: s.fx.recordEvents.at(-1)! } });
  const fact = typeof kind === 'function' ? kind(s) : kind === 'owner-entry'
    ? s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Saved before its create arrived' } })
    : s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'edit', set: { title: 'Unknown creator authority' } });
  const store = memoryStore(), keys = memoryKeyStore(), locks = inProcessLocks();
  for (const vault of Object.values(s.fx.vaults)) await keys.put(rootKeyName(vault.vaultId, rootFingerprint(vault.root)), fromHex(vault.root, 32));
  await store.commit({ events: { put: s.events.map(rowOf) }, meta: await sealedMeta(keys, {
    [META.anchor]: s.fx.people.mum.pubkey, [META.familyId]: s.fx.familyId,
    [META.records]: JSON.stringify(s.fx.recordEvents.map(wireJson)),
  }) });
  const f = await openFathom({ store, keyStore: keys, locks, clock: fixedClock(NOW), rng: insecureSeededRng('pending-publication'),
    device: s.fx.devices.mumPhone, person: s.fx.people.mum.pubkey, signer: null, outboxEndpoints: browserEndpointCodec });
  closing.push(f);
  const snapshot = f.snapshot()!;
  expect(snapshot.model.status.get(fact.id)).toEqual({ kind: 'accepted' });
  expect(snapshot.ledger.facts.has(fact.id)).toBe(true);
  expect(snapshot.model.acceptedFactIds.has(fact.id)).toBe(false);
  expect([...snapshot.model.items.values()].flatMap(item => item.result.held)).toContainEqual({ id: fact.id, reason: 'no-create' });
  return { s, f, fact, store, expected: snapshot.ledger.record.eventId };
}
const candidate = (ref: string) => ({ key: { type: 'event' as const, ref }, endpoint: RELAY,
  order: { createdAt: NOW, type: 'event' as const, ref, endpoint: RELAY } });

it('keeps opening passive even for an owner-authorized genuine pending fact', async () => {
  const h = await pending();
  expect((await h.store.outbox()).some(row => row.ref === h.fact.id)).toBe(false);
});

it('positively authorizes a genuine owner pending edit for explicit history preparation and exact stored-wire publication', async () => {
  const h = await pending(), events = await h.store.events(), counter = await h.store.meta(META.counter);
  expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected })).toMatchObject({ kind: 'committed' });
  const rows = await h.store.outbox();
  expect(rows.some(row => row.ref === h.fact.id)).toBe(true);
  const port = h.f.outbox(), view = await port.read();
  expect(view.rows.find(row => row.row.ref === h.fact.id)?.source).toEqual({ kind: 'fact', proof: 'valid-pending' });
  const prepared = await port.prepare(candidate(h.fact.id), view.configuration.revision);
  expect(prepared.kind).toBe('ready');
  if (prepared.kind !== 'ready') throw new Error('Actual Core refused positively authorized pending fact');
  expect(prepared.attempt.payload).toEqual({ kind: 'event', eventId: h.fact.id, wire: wireJson(h.fact) });
  port.release(prepared.attempt.token);
  expect(await h.store.events()).toEqual(events);
  expect(await h.store.meta(META.counter)).toBe(counter);
});

it('refuses creator-dependent child edits despite genuine ledger acceptance and pending membership', async () => {
  const h = await pending('child-todo');
  expect(await h.f.seedOutboxHistory({ expectedRecord: h.expected })).toMatchObject({ kind: 'committed' });
  expect((await h.store.outbox()).some(row => row.ref === h.fact.id)).toBe(false);
  await h.store.commit({ outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: h.fact.id }), type: 'event', ref: h.fact.id,
    createdAt: NOW, relays: {} }] } });
  const port = h.f.outbox(), view = await port.read();
  expect(await port.prepare(candidate(h.fact.id), view.configuration.revision)).toEqual({ kind: 'blocked', reason: 'not-item-authorized' });
});

function calendarPending(s: ReturnType<typeof scenario>, author: 'dadPhone' | 'samPhone'): VerifiedEvent {
  const tier = 'a9'.repeat(16), previous = s.fx.recordEvents.at(-1)!;
  // A genuine accepted record names the audience tier; actual Core derives its
  // epoch key from the held root. No test-only key lookup or model is supplied.
  s.fx.vaults.mum.tiers.audience = tier;
  const content = JSON.parse(previous.content);
  s.fx.recordEvents.push(s.fx.signAs('mum', { kind: 4464, created_at: previous.created_at + 1, tags: [],
    content: JSON.stringify({ ...content, version: content.version + 1,
      vaults: content.vaults.map((vault: { pubkey: string; tiers: Record<string, string> }) => vault.pubkey === s.fx.people.mum.pubkey
        ? { ...vault, tiers: { ...vault.tiers, [`a:${tier}`]: tier } } : vault),
    }),
  }));
  return s.fact(author, 'mum', 'audience', { type: 'cal.event', item: ITEM, op: 'edit', set: { summary: 'Waiting' } });
}
const roles: readonly { name: string; allowed: boolean; seed: (s: ReturnType<typeof scenario>) => VerifiedEvent }[] = [
  { name: 'child entry owner edit', allowed: true, seed: s => s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Waiting' } }) },
  { name: 'child entry guardian edit', allowed: false, seed: s => s.fact('mumPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Not the owner' } }) },
  { name: 'child project owner edit', allowed: true, seed: s => s.fact('samPhone', 'sam', 'own', { type: 'project', item: ITEM, op: 'edit', set: { title: 'Waiting' } }) },
  { name: 'child project guardian edit', allowed: true, seed: s => s.fact('mumPhone', 'sam', 'own', { type: 'project', item: ITEM, op: 'edit', set: { title: 'Waiting' } }) },
  { name: 'child todo guardian edit', allowed: true, seed: s => s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'edit', set: { title: 'Guardian task' } }) },
  { name: 'child todo owner tick', allowed: true, seed: s => s.fact('samPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tick' }) },
  { name: 'child todo guardian tick', allowed: false, seed: s => s.fact('mumPhone', 'sam', 'own', { type: 'todo', item: ITEM, op: 'tick' }) },
  { name: 'adult entry other owner edit', allowed: false, seed: s => s.fact('dadPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Not this vault owner' } }) },
  { name: 'adult todo owner edit', allowed: true, seed: s => s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'edit', set: { title: 'Waiting' } }) },
  { name: 'wrong-tier adult nudge edit', allowed: false, seed: s => s.fact('mumPhone', 'mum', 'family', { type: 'adult.nudge', item: ITEM, op: 'edit', set: { text: 'Wrong tier' } }) },
  { name: 'calendar guardian edit', allowed: true, seed: s => calendarPending(s, 'dadPhone') },
  { name: 'calendar child edit', allowed: false, seed: s => calendarPending(s, 'samPhone') },
];
it.each(roles)('requires positive pending authority for $name', async ({ seed, allowed }) => {
  const h = await pending(seed);
  await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  expect((await h.store.outbox()).some(row => row.ref === h.fact.id)).toBe(allowed);
  if (!allowed) await h.store.commit({ outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: h.fact.id }),
    type: 'event', ref: h.fact.id, createdAt: NOW, relays: {} }] } });
  const port = h.f.outbox(), view = await port.read();
  expect(view.rows.find(row => row.row.ref === h.fact.id)?.source).toEqual(allowed
    ? { kind: 'fact', proof: 'valid-pending' } : { kind: 'blocked', reason: 'not-item-authorized' });
  const answer = await port.prepare(candidate(h.fact.id), view.configuration.revision);
  if (allowed) {
    expect(answer.kind).toBe('ready');
    if (answer.kind === 'ready') { expect(answer.attempt.payload).toEqual({ kind: 'event', eventId: h.fact.id, wire: wireJson(h.fact) }); port.release(answer.attempt.token); }
  } else expect(answer).toEqual({ kind: 'blocked', reason: 'not-item-authorized' });
  expect(h.f.snapshot()!.model.acceptedFactIds.has(h.fact.id)).toBe(false);
});

it.each(['event', 'blob'] as const)('uses the physical %s barrier namespace even while the actual pending snapshot remains cached', async type => {
  const h = await pending(), snapshot = h.f.snapshot();
  // Model cache and physical barrier truth are independent. This platform write
  // represents the stored barrier before a subsequent Core refold observes it.
  await h.store.commit({ deleted: { put: [{ id: h.fact.id, type, author: null, c: null, at: NOW }] } });
  expect(h.f.snapshot()).toBe(snapshot); expect(snapshot!.ledger.facts.has(h.fact.id)).toBe(true);
  await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  expect((await h.store.outbox()).some(row => row.ref === h.fact.id)).toBe(type === 'blob');
  if (type === 'event') await h.store.commit({ outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: h.fact.id }), type: 'event', ref: h.fact.id, createdAt: NOW, relays: {} }] } });
  const port = h.f.outbox(), view = await port.read(), answer = await port.prepare(candidate(h.fact.id), view.configuration.revision);
  if (type === 'event') expect(answer).toEqual({ kind: 'blocked', reason: 'barred' });
  else { expect(answer.kind).toBe('ready'); if (answer.kind === 'ready') port.release(answer.attempt.token); }
});

it('ignores late acceptance of a physically erased pending source without restoring its queue row', async () => {
  const h = await pending(); await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  const port = h.f.outbox(), view = await port.read(), answer = await port.prepare(candidate(h.fact.id), view.configuration.revision);
  expect(answer.kind).toBe('ready'); if (answer.kind !== 'ready') throw new Error('Pending fixture refused');
  await h.f[SESSION_COMMIT]({ events: { del: [h.fact.id] }, outbox: { del: [outboxKeyOf({ type: 'event', ref: h.fact.id })] },
    deleted: { put: [{ id: h.fact.id, type: 'event', author: h.fact.pubkey, c: readFactTags(h.fact)!.counter, at: NOW }] } });
  expect(await port.complete(answer.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
  expect((await h.store.events()).some(row => row.id === h.fact.id)).toBe(false);
  expect((await h.store.outbox()).some(row => row.ref === h.fact.id)).toBe(false);
});

it('retires a pending publication token when the accepted record leaves mode2', async () => {
  const h = await pending(); await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  const port = h.f.outbox(), view = await port.read(), answer = await port.prepare(candidate(h.fact.id), view.configuration.revision);
  expect(answer.kind).toBe('ready'); if (answer.kind !== 'ready') throw new Error('Pending fixture refused');
  const before = (await h.store.outbox()).find(row => row.ref === h.fact.id), previous = h.s.fx.recordEvents.at(-1)!;
  const next = h.s.fx.signAs('mum', { kind: 4464, created_at: NOW, tags: [], content: JSON.stringify({ ...JSON.parse(previous.content),
    version: JSON.parse(previous.content).version + 1, storage: { mode: 1 } }) });
  await h.f.setFamily({ anchor: h.s.fx.people.mum.pubkey, familyId: h.s.fx.familyId, records: [...h.s.fx.recordEvents, next] });
  expect(h.f.snapshot()!.ledger.record.storage.mode).toBe(1);
  expect(await port.complete(answer.attempt.token, { kind: 'accepted' })).toEqual({ kind: 'ignored' });
  expect((await h.store.outbox()).find(row => row.ref === h.fact.id)).toEqual(before);
});

it('does not publish a pending edit from an item ended by an accepted tombstone', async () => {
  const h = await pending(s => {
    const edit = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Waiting' } });
    s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'tombstone' }); return edit;
  });
  expect(h.f.snapshot()!.model.deleted.has(h.fact.id)).toBe(true);
  await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  expect((await h.store.outbox()).some(row => row.ref === h.fact.id)).toBe(false);
  await h.store.commit({ outbox: { put: [{ id: outboxKeyOf({ type: 'event', ref: h.fact.id }), type: 'event', ref: h.fact.id, createdAt: NOW, relays: {} }] } });
  const port = h.f.outbox(), view = await port.read();
  expect(await port.prepare(candidate(h.fact.id), view.configuration.revision)).toEqual({ kind: 'blocked', reason: 'not-item-authorized' });
});

it('can queue positively referenced held media without turning pending authority into upload consent or reading bytes', async () => {
  const bytes = new Uint8Array([7, 8, 9, 10]), hash = toHex(sha256(bytes));
  const h = await pending(s => s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { media: [{
    media_id: 'b9'.repeat(16), type: 'photo', mime: 'image/jpeg', size: bytes.length, sha256: hash, key: 'cd'.repeat(32),
  }] } }));
  await h.store.commit({ blobs: { put: [{ sha256: hash, bytes, servers: {} }] } });
  const blob = vi.spyOn(h.store, 'blob');
  await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  expect((await h.store.outbox()).some(row => row.type === 'event' && row.ref === h.fact.id)).toBe(true);
  expect((await h.store.outbox()).some(row => row.type === 'blob' && row.ref === hash)).toBe(true);
  const port = h.f.outbox(), view = await port.read();
  expect(await port.prepare({ key: { type: 'blob', ref: hash }, endpoint: 'https://media.example',
    order: { createdAt: NOW, type: 'blob', ref: hash, endpoint: 'https://media.example' } }, view.configuration.revision)).toEqual({ kind: 'blocked', reason: 'consent-unknown' });
  expect(blob).not.toHaveBeenCalled();
});

it('keeps pending authority separate across vault, item and type alongside a folded source', async () => {
  const facts: VerifiedEvent[] = []; let anchor!: VerifiedEvent;
  const other = 'ab'.repeat(16);
  const h = await pending(s => {
    const first = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Mum pending' } });
    const second = s.fact('samPhone', 'sam', 'own', { type: 'entry', item: ITEM, op: 'edit', set: { text: 'Sam pending' } });
    const third = s.fact('mumPhone', 'mum', 'private', { type: 'todo', item: ITEM, op: 'edit', set: { title: 'Other type pending' } });
    anchor = s.fact('mumPhone', 'mum', 'private', { type: 'entry', item: other, op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'Different item' } });
    facts.push(first, second, third, anchor); return first;
  });
  expect([...h.f.snapshot()!.model.items.values()].filter(item => item.item === ITEM || item.item === other)).toHaveLength(4);
  for (const event of facts) expect(h.f.snapshot()!.ledger.facts.has(event.id)).toBe(true);
  await h.f.seedOutboxHistory({ expectedRecord: h.expected });
  const port = h.f.outbox(), view = await port.read();
  for (const event of facts) {
    expect(view.rows.find(row => row.row.ref === event.id)?.source).toEqual({ kind: 'fact', proof: event === anchor ? 'folded' : 'valid-pending' });
    expect(h.f.snapshot()!.model.acceptedFactIds.has(event.id)).toBe(event === anchor);
    const answer = await port.prepare(candidate(event.id), view.configuration.revision); expect(answer.kind).toBe('ready');
    if (answer.kind === 'ready') { expect(answer.attempt.payload).toEqual({ kind: 'event', eventId: event.id, wire: wireJson(event) }); port.release(answer.attempt.token); }
  }
});
