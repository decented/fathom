import type { Fathom } from '../core';
import { secondReader } from './crowded-second';
import { PAGE_CEILING_SEC, notePage, type PageCursor, type PageRead, pageStop, sweep } from './catch-up-paging';
import type { FamilySync, SessionHost } from './runtime-ports';

// Before a device is removed, what it wrote itself is read to the end (spec 02 §4): a removal names the device's last batch known here, and what lies past that is cut on every phone for good.
// The relays are asked for that device's facts alone, so nobody else's hold it up, and for two minutes at most, so the device being removed can't hold it up either. A relay that has given nothing by
// then isn't waited for, but what the device sent only there isn't read: it is named, and asked again for as long as the question is open.

/** How long the reading may take before the person is asked what to do. */
export const READ_DEVICE_SEC = 120;
/** Between two rounds: while the person hasn't been asked, and once they said they'd wait. */
const SOON_MS = 5_000, LATER_MS = 30_000;

/**
 * `read`: every relay of the family has given it to the end. `silent`: the time is over, one relay at least was read to its end, and the others have given nothing at all (`silentRelays`).
 * `reading`: not at the end, and still in the time it may take. `unread`: that time is over. `waits`: not at the end, and the person chose to wait.
 */
export type DeviceReading = 'read' | 'silent' | 'reading' | 'unread' | 'waits';
interface Relay { cursor: PageCursor; ended: boolean; /** Has given anything at all. */ answered: boolean }
/** What the reading has come to: `short` until it is at its end, or as good as. */
interface Found { readonly how: 'read' | 'silent' | 'short'; readonly silent: readonly string[] }
interface State { found: Found; until: number; waits: boolean; readonly heard: Set<() => void> }
const SHORT: Found = { how: 'short', silent: [] };
const readings = new WeakMap<FamilySync, Map<string, State>>();

/** What was asked for: another record, or keys that came meanwhile, can bring tiers or relays the relays weren't asked about. */
const basisOf = (f: Fathom): string => `${f.snapshot()?.ledger.record.eventId}|${f.keyAccessRevision}`;
/** Whether something the device wrote after its last batch known here lies here and can't be opened (yet): a later batch could be among it. */
const shut = (f: Fathom, device: string, person: string): boolean => {
  const ledger = f.snapshot()?.ledger, end = ledger?.chainFor(device, person).at(-1)?.range[1] ?? 0;
  return ledger?.heldFacts(device).some((fact) => fact.content === null && fact.counter > end) ?? true;
};

async function round(sync: FamilySync, f: Fathom, device: string, relays: Map<string, Relay>, now: number): Promise<void> {
  const { configuration } = await f.outbox().read();
  const ids = configuration.relays.map((relay) => relay.id);
  for (const id of [...relays.keys()]) if (!ids.includes(id)) relays.delete(id);
  for (const id of ids) if (!relays.has(id)) relays.set(id, { cursor: { since: 0 }, ended: false, answered: false }); // all of them first: one not asked yet hasn't answered either
  for (const [relayIndex, id] of ids.entries()) {
    const relay = relays.get(id)!;
    if (relay.ended) continue;
    const ask = (question: Parameters<FamilySync['receive']>[0], observe: Parameters<FamilySync['receive']>[1]) => sync.receive({ relayIndex, ...question }, observe).result.then((result) => (result.kind === 'finished' ? pageStop(result.summary.stop) : null));
    const how = await sweep(relay.cursor, 0, now, async (span) => {
      const page: PageRead = { ids: [], oldest: null, newest: null };
      const stop = await ask({ ...span, authors: [device] }, (wires) => { notePage(page, wires); if (page.ids.length > 0) relay.answered = true; });
      if (stop === 'cut') page.cut = true;
      if (stop !== 'read' && (stop !== 'cut' || page.ids.length === 0)) return null;
      relay.answered = true;
      return page;
    }, undefined, now + PAGE_CEILING_SEC, secondReader({ page: ask, devices: async () => [device], core: () => f }));
    // Something it wrote in one second can't all be had from this relay: not read to the end.
    relay.ended = how === 'ended' && !relay.cursor.owed;
  }
}
/** `last`: no more time, so one that has given nothing so far isn't waited for. */
function judge(relays: ReadonlyMap<string, Relay>, last: boolean): Found {
  const all = [...relays], open = all.filter(([, relay]) => !relay.ended);
  if (open.length === all.length) return SHORT;
  if (open.length === 0) return { how: 'read', silent: [] };
  return last && open.every(([, relay]) => !relay.answered) ? { how: 'silent', silent: open.map(([id]) => id) } : SHORT;
}

/** Whether what `device`, bound to `person`, wrote has been read to the end, asked again on every look of the flow, which is called once that changes. The first look starts the reading. */
export function readDevice(host: Pick<SessionHost, 'fathom'> & { sync: FamilySync }, { device, person }: { device: string; person: string }): DeviceReading {
  const { sync } = host, { clock } = sync, all = readings.get(sync) ?? new Map<string, State>();
  readings.set(sync, all);
  let state = all.get(device);
  if (!state) {
    const mine: State = state = { found: SHORT, until: clock.nowSeconds() + READ_DEVICE_SEC, waits: false, heard: new Set() }, relays = new Map<string, Relay>();
    all.set(device, mine);
    let basis = '', told = '';
    const ended = (): boolean => mine.found.how === 'read';
    const live = (): Fathom | null => { try { return all.get(device) === mine ? host.fathom() : null; } catch { return null; } }; // null: the session closed, or the reading was forgotten
    /** Tells what it has come to where that is new. Until the time is over there is nothing to tell but the end. */
    const look = (f: Fathom, last: boolean): void => {
      mine.found = basis === basisOf(f) && !shut(f, device, person) ? judge(relays, last) : SHORT;
      const now = JSON.stringify(mine.found);
      if (now === told || mine.found.how === 'short' && !last) return;
      told = now; for (const one of [...mine.heard]) one(); sync.recheck();
    };
    sync.schedule(READ_DEVICE_SEC * 1000, () => { const f = live(); if (f && !ended()) look(f, true); });
    void (async () => {
      for (let f = live(); f && !ended(); f = live()) {
        const now = basisOf(f);
        if (now !== basis) { basis = now; relays.clear(); }
        await round(sync, f, device, relays, clock.nowSeconds()).catch(() => undefined);
        if (!live()) return;
        look(f, clock.nowSeconds() >= mine.until);
        if (!ended()) await new Promise<void>((yes) => { sync.schedule(clock.nowSeconds() >= mine.until ? LATER_MS : SOON_MS, yes); });
      }
    })();
  }
  const { how } = state.found;
  return how !== 'short' ? how : state.waits ? 'waits' : clock.nowSeconds() < state.until ? 'reading' : 'unread';
}
/** The relays that gave nothing in the time there was, by their addresses. */
export function silentRelays(sync: FamilySync, device: string): readonly string[] { return readings.get(sync)?.get(device)?.found.silent ?? []; }
/** The person would rather wait: the reading goes on, and they aren't asked again until it is at its end or they ask for it themselves (`askAgain`). */
export function waitForDevice(sync: FamilySync, device: string): void { const state = readings.get(sync)?.get(device); if (state) state.waits = true; }
export function askAgain(sync: FamilySync, device: string): void { const state = readings.get(sync)?.get(device); if (state) state.waits = false; }
/** While the question is open: told once its time is over, and then of each change until all is read. */
export function watchDevice(sync: FamilySync, device: string, heard: (how: Found['how'], silent: readonly string[]) => void): () => void {
  const state = readings.get(sync)?.get(device);
  if (!state) return () => undefined;
  const tell = (): void => heard(state.found.how, state.found.silent);
  state.heard.add(tell);
  if (state.found.how !== 'short' || sync.clock.nowSeconds() >= state.until) tell(); // it changed before the question was on the screen
  return () => void state.heard.delete(tell);
}
/** The question is answered: a later removal of the device reads afresh. */
export function forgetReading(sync: FamilySync, device: string): void { readings.get(sync)?.delete(device); }
