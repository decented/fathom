import { render } from 'svelte/server';
import { afterEach, expect, it, vi } from 'vitest';
import { addChild, familyWorld, SAM } from '../../../../test/fakes/family-world';
import { readTell } from '../../app/child-devices';
import { restoreTellKey } from '../../app/device-db';
import { familyHost } from './family-host.svelte';
import CutsBanner from './CutsBanner.svelte';

// A child's phone that a restore removed on the parent's word doesn't learn of it, so the parent is asked to tell the child, until they say that they will (spec 02 §2).
const fake = vi.hoisted(() => ({ ports: null as unknown, snap: { session: null as unknown, sessionState: null as unknown, profiles: [] as unknown[] }, db: null as unknown }));
vi.mock('../shell/shell.svelte', () => ({ shell: { get snap() { return fake.snap; }, get db() { return fake.db; }, finishingRestore: false, familyPorts: () => fake.ports, rememberDisconnect: async () => undefined, refreshSetups: async () => undefined, refreshProfile: async () => undefined, after: () => () => undefined } }));
afterEach(() => familyHost.stop());
const shown = (): string => render(CutsBanner, { props: {} }).body.replace(/<!--.*?-->/g, '');

it('says for each that the child has to be told, and stops once the parent says that they will, also when the app is opened again', async () => {
  const w = familyWorld(), g = await w.setUpGuardian(), s = await w.open(w.main.runtime, g); await addChild(w, s, 'sam', SAM); const child = (await w.db.profiles()).find((p) => p.role === 'child')!, key = restoreTellKey(g.id), unknown = 'e'.repeat(64);
  fake.db = w.db; fake.ports = w.familyPorts; fake.snap = { session: s, sessionState: s.state(), profiles: await w.db.profiles() };
  await familyHost.refresh(); expect(familyHost.toTell).toEqual([]); expect(shown()).not.toContain('Tell Sam');
  await w.db.putSetting(key, JSON.stringify([child.device, unknown])); await familyHost.refresh();
  expect(familyHost.toTell).toMatchObject([{ device: child.device, name: 'Sam' }]); expect(shown()).toMatch(/Tell Sam: .* know that it was removed/); expect(shown()).toContain('>I\'ll tell them</button>');
  await familyHost.toldChild(child.device); expect(familyHost.toTell).toEqual([]); expect(shown()).not.toContain('Tell Sam'); expect(readTell(await w.db.setting(key))).toEqual([unknown]);
  await familyHost.toldChild(unknown); expect(await w.db.setting(key)).toBeNull(); await s.close();
});

it('asks about a child\'s device that showed only after a restore, and says that it is sent no new keys until then', () => {
  familyHost.unseen = [{ device: 'd'.repeat(64), label: 'Tablet', name: 'Sam' }]; const text = shown(); familyHost.unseen = [];
  expect(text).toMatch(/Tablet[^]*Sam/); expect(text).toContain('Fathom sends it no new keys from here'); expect(text.match(/<button/g)).toHaveLength(2); expect(shown()).not.toContain('Tablet');
});
