import { mkdirSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { tempDir } from './exports';
import { pairingUriFromQr } from './pairing-uri';
import type { RecordedFrame, RelayFixture } from './relay';
import { makeSyncFamilyFixture } from './sync-family';

// What a signer relay or a family relay reads in the clear, from a recorder's frames (spec 05 §10, 16 §27). The adapter is not what is on trial here: its callers are (every one of them chose the client key),
// so these helpers are used on a real-adapter run through the app's own screens, never on a call made by a test.

export interface WireKeys {
  /** EVENT authors, either direction. */
  authors: Set<string>;
  /** EVENT `p` tags, either direction. */
  ps: Set<string>;
  /** REQ `authors` filters. */
  reqAuthors: Set<string>;
  /** REQ `#p` filters. */
  reqPs: Set<string>;
  kinds: Set<number>;
  /** Kind-24133 EVENT frames, either direction. */
  requests: number;
  /** AUTH answers the client sent: the signed events. */
  auths: { pubkey: string; kind: number }[];
}

type WireEvent = { pubkey: string; kind: number; tags: string[][] };
const eventOf = (frame: unknown[]): WireEvent | null => {
  if (frame[0] !== 'EVENT') return null;
  // A client's EVENT is ["EVENT", event]; a relay's is ["EVENT", subscription, event].
  const event = (typeof frame[1] === 'string' ? frame[2] : frame[1]) as WireEvent | undefined;
  return event && typeof event.pubkey === 'string' ? event : null;
};

export function wireKeys(frames: readonly RecordedFrame[]): WireKeys {
  const keys: WireKeys = { authors: new Set(), ps: new Set(), reqAuthors: new Set(), reqPs: new Set(), kinds: new Set(), requests: 0, auths: [] };
  for (const { direction, frame } of frames) {
    const event = eventOf(frame);
    if (event) {
      keys.authors.add(event.pubkey); keys.kinds.add(event.kind);
      if (event.kind === 24133) keys.requests++;
      for (const tag of event.tags) if (tag[0] === 'p' && tag[1]) keys.ps.add(tag[1]);
    } else if (frame[0] === 'REQ') {
      for (const filter of frame.slice(2) as { authors?: string[]; '#p'?: string[] }[]) {
        for (const key of filter.authors ?? []) keys.reqAuthors.add(key);
        for (const key of filter['#p'] ?? []) keys.reqPs.add(key);
      }
    } else if (frame[0] === 'AUTH' && direction === 'in' && typeof frame[1] === 'object' && frame[1] !== null) keys.auths.push(frame[1] as { pubkey: string; kind: number });
  }
  return keys;
}

/** Every place a key shows in the clear in these frames. Empty when it shows nowhere. */
export function whereKeyShows(frames: readonly RecordedFrame[], key: string): string[] {
  const keys = wireKeys(frames), found: string[] = [];
  if (keys.authors.has(key)) found.push('EVENT author');
  if (keys.ps.has(key)) found.push('EVENT p');
  if (keys.reqAuthors.has(key)) found.push('REQ authors');
  if (keys.reqPs.has(key)) found.push('REQ #p');
  if (keys.auths.some((auth) => auth.pubkey === key)) found.push('AUTH');
  return found;
}

/**
 * Section 7's assertion on a signer relay's frames, with its positive control: the client key named in the `nostrconnect://` URI shows, as an author, and in at least one kind-24133 request, so a run that saw
 * nothing cannot pass. Before the fix that client key IS the device key, so the control holds and the absence is what fails.
 */
export function expectNoDeviceKeyOnSignerRelay(frames: readonly RecordedFrame[], opts: { client: string; deviceKeys: readonly string[]; label: string }): void {
  const keys = wireKeys(frames);
  expect(keys.requests, `${opts.label}: the recorder saw kind-24133 traffic`).toBeGreaterThan(0);
  expect(keys.authors.has(opts.client), `${opts.label}: the client key from the pairing URI is an author on the signer relay`).toBe(true);
  for (const key of opts.deviceKeys) expect(whereKeyShows(frames, key), `${opts.label}: the device key ${key.slice(0, 8)} on the signer relay`).toEqual([]);
  expect([...keys.kinds], `${opts.label}: only kind 24133 on the signer relay`).toEqual([24133]);
  expect(keys.auths, `${opts.label}: no AUTH answer on the signer relay`).toEqual([]);
}

/** Section 7's assertion on a family relay's frames, with its positive control: AUTH happened, by the device key, so the session key's absence means something. */
export function expectFamilyRelayClean(frames: readonly RecordedFrame[], opts: { client: string; deviceKeys: readonly string[]; label: string }): void {
  const keys = wireKeys(frames);
  expect(keys.auths.length, `${opts.label}: the family relay asked for and got AUTH`).toBeGreaterThan(0);
  expect(keys.kinds.has(24133), `${opts.label}: no kind 24133 on a family relay`).toBe(false);
  expect(whereKeyShows(frames, opts.client), `${opts.label}: the client key on a family relay`).toEqual([]);
  for (const auth of keys.auths) expect(opts.deviceKeys, `${opts.label}: AUTH only by the device key`).toContain(auth.pubkey);
}

/** A restored adult in mode 2 on the fixture relays, through "I have used Fathom before": `pair` approves the sign-in. */
export async function restoreOnFixtures(page: Page, relays: RelayFixture[], name: string, pair: (uri: string) => Promise<unknown> | void): Promise<void> {
  await page.goto('/');
  await page.getByRole('link', { name: 'Set up Fathom' }).click();
  await pair(await pairingUriFromQr(page));
  await page.getByRole('button', { name: 'Yes, I have' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Restore from a file' })).toBeVisible({ timeout: 45_000 });
  const dir = tempDir(`signer-wire-${name}`); mkdirSync(dir, { recursive: true });
  const { path, privateTier } = await makeSyncFamilyFixture(dir, 'seed.fathom', { relays: relays.map((relay) => relay.endpoint), facts: 1 });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Choose your file' }).click()]);
  await chooser.setFiles(path);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await page.getByRole('button', { name: 'Restore it', exact: true }).click(); // how old the backup is (05 §9)
  await expect(page.getByRole('heading', { level: 1, name: /^Today/ })).toBeVisible({ timeout: 120_000 });
  // The restored facts are out, so a further step starts from a settled device.
  await expect.poll(() => relays.every((relay) => relay.events().some((event) => event.kind === 4460 && event.tags[0]?.[1] === privateTier)), { timeout: 60_000 }).toBe(true);
}

/** Makes this profile what a trial install holds: a bunker URI in `signer`, and no `session` value beside it. On a build with no session key the row is not there and this changes nothing. */
export const forgetSessionSlot = (page: Page): Promise<void> => page.evaluate(async () => {
  const open = (name: string): Promise<IDBDatabase> => new Promise((done, fail) => { const request = indexedDB.open(name); request.onsuccess = () => done(request.result); request.onerror = () => fail(request.error); });
  const device = await open('fathom-device');
  const rows = await new Promise<{ id: string }[]>((done, fail) => { const request = device.transaction('profiles').objectStore('profiles').getAll(); request.onsuccess = () => done(request.result as { id: string }[]); request.onerror = () => fail(request.error); });
  device.close();
  const keys = await open('fathom-keys');
  await new Promise<void>((done, fail) => {
    const tx = keys.transaction('values', 'readwrite');
    for (const row of rows) tx.objectStore('values').delete(`${row.id}/session`);
    tx.oncomplete = () => done(); tx.onerror = () => fail(tx.error);
  });
  keys.close();
});
