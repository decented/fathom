import { setTimeout } from 'node:timers/promises';
import { expect } from 'vitest';
import type { LookResult } from '../../src/lib/app/look-for-sync';
import type { ProfileSession } from '../../src/lib/app/runtime';
import { beginStorageMode, runStorageMode, STORAGE_MODE_FLOW } from '../../src/lib/app/storage-mode';
import { browserEndpointCodec } from '../../src/lib/platform/browser/sync-endpoint';
import { addressedTo, type Family, type Phone, recordIn } from './family-on-relay';

// Spec 05 §1 "Sync turned off, and on again" on the made-up family of family-on-relay.ts: the change of storage and the press, as the screens make them.

export const FIRST_RELAY = 'wss://relay.example', ON = { mode: 2 as const, relays: [FIRST_RELAY], media: [] as string[] }, OFF = { mode: 1 as const };
export const FOUND: LookResult = { kind: 'looked', sync: 'on', unread: [], gap: false, more: false }, STILL_OFF: LookResult = { ...FOUND, sync: 'off' };
/** The newest version of the family record a phone holds. */
export const head = (p: { session: ProfileSession }) => p.session.snapshot()!.records.at(-1)!;

/** Settings, Storage: the change as the screen makes it, waited for until it is accepted. */
export async function change(f: Family, p: Pick<Phone, 'session'>, input: typeof OFF | { mode: 2; relays: string[]; media: string[] }): Promise<void> {
  const before = head(p).version;
  expect(await p.session.withHost((h) => beginStorageMode(h, input, browserEndpointCodec))).toEqual({ ok: true, changed: true });
  p.session.addHostPending(STORAGE_MODE_FLOW, (h, signal) => runStorageMode(h, { clock: f.w.clock, confirm: async () => true, onError: (e: unknown) => void f.errors.push(String(e)) } as never, signal));
  p.session.retry();
  expect(await f.until(() => head(p).version > before, 60)).toBe(true);
}
type Key = Phone['key'];
/** Waits until the newest version `by` holds lies on a relay as a message to each of these: a look before that finds nothing newer, and on a busy machine less is done in a minute of the test's clock. */
export async function arrived(f: Family, by: { session: ProfileSession }, ...to: ({ key: Key } | Key)[]): Promise<void> {
  for (const x of to) {
    const key = 'key' in x ? x.key : x, { version } = head(by);
    expect(await f.until(() => [...f.relay.events, ...(f.other?.events ?? [])].some((e) => addressedTo(e, key.pubkey) && recordIn(e, key) === version), 240)).toBe(true);
  }
}
/** Settings, Sync: "Look for it now". */
export async function look(f: Family, p: { session: ProfileSession }): Promise<LookResult> {
  let said: LookResult | null = null;
  void p.session.lookForSync().result.then((r) => { said = r; });
  // The relay's answers take no time on the test's clock: a minute going by meanwhile would be one that doesn't answer.
  for (let n = 0; said === null && n < 400; n++) await setTimeout(25);
  if (said === null) await f.until(() => said !== null, 10);
  expect(said).not.toBeNull();
  return said!;
}
