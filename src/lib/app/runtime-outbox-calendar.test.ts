import { afterEach, expect, it, vi } from 'vitest';
import { runtimeOutboxFixture } from '../../../test/fixtures/runtime-outbox';
import type { OutboxTransport } from './outbox-driver';
import type { CalendarTransport } from './calendar-transport';

// Spec 09 B.4: the publish lane rebuilds its transport from a fixed list (`noting`); the pool view's calendar channel must survive that, unchanged.
const loaded = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock('./session-outbox-lifecycle', async original => {
  const actual = await original<typeof import('./session-outbox-lifecycle')>();
  return { ...actual, createSessionOutboxLifecycle: (ports: Parameters<typeof actual.createSessionOutboxLifecycle>[0]) =>
    actual.createSessionOutboxLifecycle({ ...ports, load: attachment => { const transport = ports.load(attachment); loaded.push(transport); return transport; } }) };
});
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); loaded.length = 0; });
/** Queues one blob removal (as the removal half's test does) so the publish lane loads its transport, and returns that transport. */
async function lane(h: Awaited<ReturnType<typeof runtimeOutboxFixture>>) {
  const hash = 'ab'.repeat(32);
  await h.stores.mum.commit({ meta: { [`removal:blob:${hash}`]: JSON.stringify({ v: 1, servers: ['https://media.example'], at: 1_800_000_000, relays: {} }) } });
  const session = await h.tab().open();
  await h.mode(session.fathom(), 2, true);
  // The lane's first start imports its modules lazily; a cold import can outlast `until`.
  await vi.waitFor(() => { expect(loaded.length).toBeGreaterThan(0); }, { timeout: 15_000, interval: 20 });
  return await loaded.at(-1) as OutboxTransport & Partial<CalendarTransport>;
}

it('the publish lane passes the calendar channel through as it is', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true });
  const published = { result: Promise.resolve({ kind: 'accepted' as const }), settled: Promise.resolve() };
  const read = { stop: 'eose' as const, events: ['{"fixture":"wire"}'] };
  const calendar = { setCalendarGrants: vi.fn(), protectCalendarKeys: vi.fn(), beginCalendarPublication: vi.fn(() => published), readCalendar: vi.fn(async () => read) };
  h.setLoad(async attachment => { (attachment.role === 'live' ? h.liveAttachments : h.attachments).push(attachment); return { ...h.transport(), ...calendar, deleteBlob: async () => ({ kind: 'accepted' as const }) }; });
  const transport = await lane(h);
  const grants = [{ share: 'a1'.repeat(16), pub: 'ab'.repeat(32), relays: ['wss://relay.example'] }], signal = new AbortController().signal;
  transport.setCalendarGrants!(grants);
  expect(calendar.setCalendarGrants).toHaveBeenCalledWith(grants);
  transport.protectCalendarKeys!(['de'.repeat(32)]);
  expect(calendar.protectCalendarKeys).toHaveBeenCalledWith(['de'.repeat(32)]);
  const input = { endpoint: { id: 'wss://relay.example', url: 'wss://relay.example', aliases: ['wss://relay.example'] }, payload: { kind: 'event' as const, eventId: 'cd'.repeat(32), wire: '{}' } };
  expect(transport.beginCalendarPublication!(input, signal)).toBe(published);
  expect(calendar.beginCalendarPublication).toHaveBeenCalledWith(input, signal);
  const filter = { kinds: [30872] as const, authors: ['ab'.repeat(32)] as [string], limit: 4 as const };
  expect(await transport.readCalendar!({ endpoint: 'wss://relay.example', filter }, signal)).toBe(read);
  expect(calendar.readCalendar).toHaveBeenCalledWith({ endpoint: 'wss://relay.example', filter }, signal);
});

it('the publish lane offers no calendar channel when the transport has none', async () => {
  const h = await runtimeOutboxFixture(cleanup, 2, { automatic: true });
  h.setLoad(async attachment => { (attachment.role === 'live' ? h.liveAttachments : h.attachments).push(attachment); return { ...h.transport(), deleteBlob: async () => ({ kind: 'accepted' as const }) }; });
  const transport = await lane(h);
  expect(transport.setCalendarGrants).toBeUndefined(); expect(transport.protectCalendarKeys).toBeUndefined(); expect(transport.beginCalendarPublication).toBeUndefined(); expect(transport.readCalendar).toBeUndefined();
});
