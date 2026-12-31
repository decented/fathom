import { afterEach, expect, it } from 'vitest';
import { type Family, familyOnRelay, save, shows } from '../../../test/fixtures/family-on-relay';
import { arrived, change, FOUND, head, look, OFF, ON } from '../../../test/fixtures/sync-off-and-on';

// Spec 05 §1 "Sync turned off, and on again": a phone that wrote a great deal while sync was off sends all of it, also when the app is closed half-way.

const open: Family[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const MANY = 520;

it(`sends all of ${MANY} entries, each once, closed half-way`, { timeout: 1_100_000 }, async () => {
  const f = await familyOnRelay('sync on again: many'); open.push(f);
  const mum = await f.phone('mum'), dad = await f.phone('dad'); await f.pass(20);
  await change(f, mum, OFF); await f.until(() => head(dad).storage.mode === 1, 60);
  const ids: string[] = []; for (let n = 0; n < MANY; n++) ids.push(await save(dad, f.dad.pubkey, 1000 + n));
  await change(f, mum, ON);
  await arrived(f, mum, dad);
  const sent = () => { const relay = new Set(f.relay.events.map((e) => e.id)); return ids.filter((id) => relay.has(id)).length; };
  // The connection goes after 200 of them, and then the app is closed.
  const own = new Set(ids); let through = 0; f.relay.away.for = (e) => own.has(e.id) && ++through > 200;
  expect(sent()).toBe(0); expect(await look(f, dad)).toEqual(FOUND);
  await f.until(() => sent() === 200, 60); await dad.close(); f.relay.away.for = null;
  await f.pass(5); expect(sent()).toBe(200);
  await dad.open(); await f.until(() => sent() === MANY, 180);
  expect(sent()).toBe(MANY); expect(new Set(f.relay.events.map((e) => e.id)).size).toBe(f.relay.events.length);
  await f.until(() => ids.every((_, n) => shows(mum, 1000 + n)), 180);
  expect(ids.filter((_, n) => !shows(mum, 1000 + n)).length).toBe(0);
});
