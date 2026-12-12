import { IDBKeyRange } from 'fake-indexeddb';
import * as nip44 from 'nostr-tools/nip44';
import { finalizeEvent } from 'nostr-tools/pure';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { wireJson } from '../events/wire';
import * as ports from '../ports';

// Spec 02 §3: a device with a large store can still be a source, and strangers' wraps cannot stop it. Slow (minutes): `npm run test:source-large`.
const large = process.env['FATHOM_LARGE'] === '1';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function ceremony(entries: number) {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  const h = await deviceSetupPairFixture({ entries }); cleanup.push(() => h.close());
  const steps: Record<string, number> = {};
  const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => { const at = Date.now(); try { return await work(); } finally { steps[name] = Date.now() - at; } };
  const issued = await timed('issue', () => h.source.issueDeviceSetupSource()); if (issued.kind !== 'issued') throw Error('issue: ' + JSON.stringify(issued));
  const target = await h.target(issued.qr); target.keys.lock();
  const accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire); if (accepted.kind !== 'candidate') throw Error('hello: ' + JSON.stringify(accepted));
  const bound = await timed('confirm', () => h.source.confirmDeviceSetupSource(accepted.candidate)); if (bound.kind !== 'bound') throw Error('bind: ' + JSON.stringify(bound));
  const staged = await timed('stage', () => h.source.stageDeviceSetupSource(bound.fact, { maxWraps: 32 })); if (staged.kind !== 'staged' || staged.pending) throw Error('stage: ' + JSON.stringify(staged));
  return { h, bound, steps, timed };
}

it.runIf(large)('a store of 9,000 ordinary entries can be a source: the proof and the packet both finish', async () => {
  const { h, bound, steps, timed } = await ceremony(9000);
  const packet = await timed('packet', () => h.source.readDeviceSetupSourcePacket(bound.fact));
  console.log('9000 entries, ms per step', JSON.stringify(steps));
  expect(packet.kind).toBe('packet');
}, 1_800_000);

it.runIf(large)('8,300 strangers\' wraps hold nothing: the packet still comes, and the time it takes is written down', async () => {
  const { h, bound, steps, timed } = await ceremony(0);
  const device = h.s.fx.devices.mumPhone.pubkey, now = h.clock.nowSeconds(), rng = ports.insecureSeededRng('large-strangers');
  const sealer = rng.bytes(32), inner = finalizeEvent({ kind: 4999, tags: [], created_at: now, content: 'junk' }, sealer);
  const sealed = nip44.encrypt(JSON.stringify(inner), nip44.getConversationKey(sealer, device));
  const seal = finalizeEvent({ kind: 13, tags: [], created_at: now, content: sealed }, sealer);
  const rows = [];
  for (let i = 0; i < 8300; i++) {
    const outer = rng.bytes(32), event = finalizeEvent({ kind: 1059, tags: [['p', device]], created_at: now - i, content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(outer, device)) }, outer);
    rows.push({ id: event.id, wire: wireJson(event as never), kind: 1059, author: event.pubkey, v: null, c: null, authored: false, storedAt: now });
  }
  await h.sourceStore.commit({ events: { put: rows } });
  const packet = await timed('packet', () => h.source.readDeviceSetupSourcePacket(bound.fact));
  console.log('8300 wraps, ms per step', JSON.stringify(steps));
  expect(packet.kind).toBe('packet');
}, 1_800_000);
