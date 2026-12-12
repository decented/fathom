import { describe, expect, it } from 'vitest';
import { scenario } from '../../../../test/fixtures/scenario';
import { snapshotOf, itemId } from '../../../../test/fixtures/views';
import { fakeSigner } from '../../../../test/fake-signer/signer';
import { fixedClock, insecureSeededRng } from '../ports';
import { verifySignedEvent } from '../events/event';
import type { SaveRequest } from '../pipeline/save';
import { judgeConcern } from './concern';
import type { MetaVault } from '../keys/meta-seal';
import { concernWrite, prepareConcern } from './concern-send';
import { openIdentityWrap } from './identity-wrap';
import { localCopies, judgeLocalConcern } from './local-concern';

describe('child AI concern notes', () => {
  it('binds an offline envelope to one guardian, family and pair of live devices', () => {
    const s = scenario({}, { offline: true });
    s.standardFamily();
    const { mum, dad, sam, ada } = s.fx.people;
    const { mumPhone, dadPhone, samPhone, tabletAda } = s.fx.devices;
    const familyId = s.fx.familyId;
    const clock = fixedClock(1_800_000_000);
    const entry = itemId(9);
    s.fact('samPhone', 'sam', 'own', {
      type: 'entry',
      item: entry,
      op: 'create',
      set: { mode: 'guided_ai', date: '2026-12-01', text: 'A new kite' },
    });
    const snap = snapshotOf(s);
    const profiles = [
      { person: mum.pubkey, device: mumPhone.pubkey, familyId },
      { person: dad.pubkey, device: dadPhone.pubkey, familyId },
      { person: mum.pubkey, device: tabletAda.pubkey, familyId },
      { person: ada.pubkey, device: tabletAda.pubkey, familyId },
      { person: mum.pubkey, device: mumPhone.pubkey, familyId: itemId(90) },
    ];
    const copies = localCopies(
      snap,
      sam.pubkey,
      samPhone,
      { entry, note: 'Ask about the kite.' },
      profiles,
      insecureSeededRng('offline concern recipient'),
      clock,
    );
    expect(copies.map((c) => c.person)).toEqual([mum.pubkey, dad.pubkey]);
    const forDad = copies[1]!;
    const receive = (key: typeof dadPhone, person: string) =>
      judgeLocalConcern(snap, person, key, forDad.id, forDad.wire).kind;
    expect(receive(dadPhone, dad.pubkey)).toBe('file');
    expect(receive(mumPhone, mum.pubkey)).toBe('discard');
    expect(receive(dadPhone, mum.pubkey)).toBe('discard');
    expect(receive(tabletAda, ada.pubkey)).toBe('discard');
    const wrongFamily = {
      ...snap,
      ledger: { ...snap.ledger, record: { ...snap.ledger.record, familyId: itemId(93) } },
    };
    expect(judgeLocalConcern(wrongFamily, dad.pubkey, dadPhone, forDad.id, forDad.wire).kind).toBe('discard');
    const removed = new Map(snap.ledger.devices);
    removed.set(samPhone.pubkey, { ...removed.get(samPhone.pubkey)!, cut: '1' });
    const afterRemoval = { ...snap, ledger: { ...snap.ledger, devices: removed } };
    expect(judgeLocalConcern(afterRemoval, dad.pubkey, dadPhone, forDad.id, forDad.wire).kind).toBe('discard');
  });

  it('addresses guardians only, waits for the matching entry and files one marker in its keepers tier', async () => {
    const s = scenario();
    s.standardFamily();
    const { sam, mum, dad, ada } = s.fx.people,
      { samPhone, mumPhone } = s.fx.devices;
    const entry = itemId(53),
      note = 'Check in about today.';
    const request: SaveRequest = {
      vaultOwner: sam.pubkey,
      tierName: 'own',
      content: {
        type: 'entry',
        item: entry,
        op: 'create',
        set: { date: '2026-11-30', mode: 'guided_ai', text: 'My words' },
      },
    };
    s.fact('mumPhone', 'sam', 'own', {
      type: 'child.policy',
      op: 'create',
      item: itemId(97),
      set: {
        ai_enabled: true,
        model_log_turn: {
          primary: {
            connection: itemId(98),
            kind: 'device',
            provider: 'llama-cpp',
            endpoint: 'https://localhost:8080/v1',
            model: 'fixture',
            via: 'direct',
          },
        },
      },
    });
    const snap = snapshotOf(s);
    const clock = fixedClock(1_800_000_000);
    const vault = {
      seal: (_name: string, plain: string) => plain,
      open: (_name: string, plain: string) => plain,
    } as MetaVault;
    const pending = prepareConcern(snap, sam.pubkey, samPhone, { entry, note }, insecureSeededRng('enabled concern draft'), clock, vault)!;
    expect(pending.packet).not.toContain(note);
    const write = concernWrite(snap, sam.pubkey, samPhone, [request], pending, clock, vault)!;
    s.fact('mumPhone', 'sam', 'own', {
      type: 'child.policy',
      op: 'edit',
      item: itemId(97),
      set: { ai_enabled: false },
    });
    const disabled = snapshotOf(s);
    expect(
      prepareConcern(disabled, sam.pubkey, samPhone, { entry, note }, insecureSeededRng('revoked concern draft'), clock, vault),
    ).toBeNull();
    expect(concernWrite(disabled, sam.pubkey, samPhone, [request], pending, clock, vault)).toEqual({});
    expect(write.events?.put).toHaveLength(2);
    expect(JSON.stringify(write)).not.toContain(note);
    const rows = write.events!.put!.map((row) => verifySignedEvent(JSON.parse(row.wire))!);
    expect(rows.map((e) => e.tags[0]?.[1]).sort()).toEqual([mum.pubkey, dad.pubkey].sort());
    const wrap = rows.find((e) => e.tags[0]?.[1] === mum.pubkey)!;
    expect(await openIdentityWrap({ wrap, signer: fakeSigner({ key: ada.key }) })).toMatchObject({ ok: false });
    const opened = await openIdentityWrap({ wrap, signer: fakeSigner({ key: mum.key }) });
    if (!opened.ok || opened.kind !== 'concern') throw Error('Did not open');
    const judge = () => judgeConcern(snapshotOf(s), mum.pubkey, mumPhone.pubkey, opened.from, opened.value);
    expect(judge().kind).toBe('await-entry');
    s.fact('tabletAda', 'ada', 'own', { ...request.content, set: { ...request.content.set } });
    expect(judge().kind).toBe('await-entry');
    s.fact('samPhone', 'sam', 'own', { ...request.content });
    const decision = judge();
    if (decision.kind !== 'file') throw Error('Did not file');
    expect(decision.request).toMatchObject({
      vaultOwner: sam.pubkey,
      tierName: 'keepers',
      content: { type: 'entry.concern', set: { entry, note } },
    });
    s.fact('mumPhone', 'sam', 'keepers', decision.request.content);
    expect(judge().kind).toBe('already-filed');
    expect(judgeConcern(snapshotOf(s), sam.pubkey, samPhone.pubkey, samPhone.pubkey, opened.value).kind).toBe(
      'discard',
    );
    expect(judgeConcern(snapshotOf(s), mum.pubkey, mumPhone.pubkey, mumPhone.pubkey, opened.value).kind).toBe(
      'discard',
    );
  });
});
