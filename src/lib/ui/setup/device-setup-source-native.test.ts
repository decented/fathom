import { afterEach, expect, it, vi } from 'vitest';
import { IDBKeyRange } from 'fake-indexeddb';
import { deviceSetupPairFixture } from '../../../../test/fixtures/device-setup-pair';
import { createDeviceSetupSource } from './device-setup-source.svelte';
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
it('the source dialogue stages from its actual core and native target binding without treating queued envelopes as delivery', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close()); const controller = createDeviceSetupSource(h.source, h.clock); cleanup.push(() => controller.close());
  const issued = await controller.start(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') throw Error('source issue held');
  const target = await h.target(issued.qr); expect((await controller.receive(target.original.wire)).kind).toBe('candidate');
  const bound = await controller.confirm(); expect(bound.kind).toBe('bound'); const staged = await controller.stage(); expect(staged.kind).toBe('staged');
  expect(controller.state.bound).toBe(bound); expect(controller.state.words).toBeNull(); const queued = await h.sourceStore.outbox(); expect(queued.length).toBeGreaterThan(0);
  await controller.close(); expect(h.source.writable).toBe(true); expect(controller.state.bound).toBe(bound);
});

it('a new source controller discovers and explicitly stages the original actual Core binding without a second ceremony', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close()); const first = createDeviceSetupSource(h.source, h.clock); cleanup.push(() => first.close());
  const issued = await first.start(); if (issued.kind !== 'issued') throw Error('fixture issue'); const target = await h.target(issued.qr);
  expect((await first.receive(target.original.wire)).kind).toBe('candidate'); const confirmed = await first.confirm(); if (confirmed.kind !== 'bound') throw Error('fixture confirmation'); await first.close();
  const issue = vi.spyOn(h.source, 'issueDeviceSetupSource'), hello = vi.spyOn(h.source, 'acceptDeviceSetupSourceHello'), confirm = vi.spyOn(h.source, 'confirmDeviceSetupSource');
  const resumed = createDeviceSetupSource(h.source, h.clock); cleanup.push(() => resumed.close());
  expect(await resumed.inspect()).toEqual({ kind: 'preparations', items: [{ fact: confirmed.fact, device: target.device.pubkey }] });
  expect(resumed.state.bound).toBeNull(); expect(resumed.select(resumed.state.preparations[0]!)).toEqual({ kind: 'selected' });
  expect(await resumed.stage()).toMatchObject({ kind: 'staged', fact: confirmed.fact, pending: 0 }); expect(resumed.state.bound).toBeNull();
  expect(issue).not.toHaveBeenCalled(); expect(hello).not.toHaveBeenCalled(); expect(confirm).not.toHaveBeenCalled();
});
