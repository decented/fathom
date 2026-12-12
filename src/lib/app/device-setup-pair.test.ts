import { IDBKeyRange } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { deviceSetupPairFixture } from '../../../test/fixtures/device-setup-pair';
import { OpeningScope } from '../core/opening';
import { parseWire } from '../core/events/wire';
import { verifySignedEvent } from '../core/events/event';
import { openDeviceSetupMessage } from '../core/sync/device-setup-message';
import { openDeviceRecordEnvelope } from '../core/sync/device-record-envelope';
import { META } from '../core/store/store';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });
it('joins actual source issuance, fresh target reservation, genuine hello, confirmation and blocked root staging', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
  const target = await h.target(issued.qr), accepted = await h.source.acceptDeviceSetupSourceHello(target.original.wire);
  expect(accepted.kind).toBe('candidate'); if (accepted.kind !== 'candidate') return;
  const confirmed = await h.source.confirmDeviceSetupSource(accepted.candidate); expect(confirmed.kind).toBe('bound'); if (confirmed.kind !== 'bound') return;
  expect(h.source.snapshot()!.ledger.devices.get(target.device.pubkey)?.bindingFactId).toBe(confirmed.fact);
  expect(await h.source.stageDeviceSetupSource(confirmed.fact, { maxWraps: 32 })).toMatchObject({ kind: 'staged', pending: 0 });
  const outers = (await h.sourceStore.events()).filter(row => row.kind === 1059 && verifySignedEvent(parseWire(row.wire))!.tags.some(tag => tag[0] === 'p' && tag[1] === target.device.pubkey));
  const scope = new OpeningScope(), roots: string[] = [], records: string[] = [];
  try {
    for (const row of outers) {
      let opened: ReturnType<typeof openDeviceSetupMessage> | null = null;
      try { opened = openDeviceSetupMessage(row.wire, target.device, scope, () => {}); }
      catch { records.push(openDeviceRecordEnvelope(row.wire, target.device, scope).record.id); }
      if (opened) { expect(opened.kind).toBe('root'); if (opened.kind === 'root') { expect(opened.recipientBinding).toBe(confirmed.fact); expect(opened.sender).toBe(h.s.fx.devices.mumPhone.pubkey); roots.push(opened.vault); } }
    }
    expect(roots.sort()).toEqual([h.s.fx.vaults.mum.vaultId, h.s.fx.vaults.sam.vaultId, h.s.fx.vaults.ada.vaultId].sort());
    expect(roots).not.toContain(h.s.fx.vaults.dad.vaultId);
    expect(records.sort()).toEqual(h.s.fx.recordEvents.map(event => event.id).sort());
    expect((await h.sourceStore.outbox()).filter(row => outers.some(event => event.id === row.ref)).every(row => Object.keys(row.relays).length === 0)).toBe(true);
    expect(await target.store.meta(META.anchor)).toBeNull(); expect(await target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(target.row.id))?.deviceSetup).toBe(target.row.deviceSetup);
  } finally { scope.cancel(); }
});

it('refuses a genuinely issued retained source code when the target hello is locally staged after source expiry', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange); const h = await deviceSetupPairFixture(); cleanup.push(() => h.close());
  const issued = await h.source.issueDeviceSetupSource(); expect(issued.kind).toBe('issued'); if (issued.kind !== 'issued') return;
  const claim = h.ports.claimStore;
  h.ports.claimStore = async (...args) => { const store = await claim(...args), read = store.deletedRows; store.deletedRows = async () => { const rows = await read.call(store); await h.clock.advance(600_000); return rows; }; return store; };
  const target = await h.target(issued.qr); expect(target.result).toMatchObject({ hello: 'staged', held: 'expired' });
  expect(await h.source.acceptDeviceSetupSourceHello(target.original.wire)).toEqual({ kind: 'ignored' });
  expect(h.source.snapshot()!.ledger.devices.has(target.device.pubkey)).toBe(false);
  expect(await target.store.meta(META.familyId)).toBeNull(); expect((await h.db.profile(target.row.id))?.deviceSetup).toBe(target.row.deviceSetup);
});
