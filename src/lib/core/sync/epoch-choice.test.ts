import { expect, it } from 'vitest';
import { lastBatch } from '../../../../test/fixtures/key-phone';
import { listDevices, scenario } from '../../../../test/fixtures/scenario';
import { newDeviceKey, readFactTags } from '../events/fact-event';
import { type KeyLookup, openFact, sealFact } from '../events/seal';
import { parseFamilyRecord } from '../family/record';
import { epochId, tierKey } from '../keys/vault';
import { buildLedger } from '../model/ledger';
import { insecureSeededRng } from '../ports';
import { chooseEpochs, EPOCHS_SENT_MAX, neverLeftOut } from './epoch-choice';

const A = newDeviceKey(insecureSeededRng('choice tablet a')), B = newDeviceKey(insecureSeededRng('choice tablet b'));
const numbers = (epochs: readonly string[]) => epochs.map((epoch) => Number(/^e(\d+)-/.exec(epoch)![1]));

/** Mum's phone wrote under e1 and `mum`; two tablets under an epoch each for `a` and `b`. */
function world(each: { a: number[]; b: number[]; mum?: number[] }) {
  const s = scenario({ tabletA: { key: A, owner: 'mum' }, tabletB: { key: B, owner: 'mum' } }); s.standardFamily(); listDevices(s, 'mum', A, B);
  s.bindChild('mumPhone', A); s.bindChild('mumPhone', B);
  let n = 0, under = 0; const { mum } = s.fx.vaults, tier = mum.tiers.family!, id = (epoch: number) => epochId(epoch, mum.root), original = s.fx.sealWith;
  s.fx.sealWith = (...args) => {
    const event = original(...args); if (under === 0) return event;
    const opened = openFact(event, s.fx.keyFor); if (!opened.ok) throw new Error('the fixture opens its own facts');
    return sealFact({ key: args[0], tierId: tier, epochId: id(under), tierKey: tierKey(mum.root, id(under), tier), content: opened.fact.content, counter: readFactTags(event)!.counter, createdAt: event.created_at, rng: insecureSeededRng(`choice ${event.id}`) });
  };
  for (const [by, list] of [[A, each.a], [B, each.b], ['mumPhone', each.mum ?? []]] as const) {
    for (const epoch of list) { under = epoch; s.fact(by, 'mum', 'family', { type: 'entry', item: (++n).toString(16).padStart(32, '0'), op: 'create', set: { date: '2026-01-01', mode: 'write', text: 'x' } }); }
    under = 0; if (list.length > 0) s.batch(by);
  }
  s.batch('mumPhone');
  const keyFor: KeyLookup = (tierId, epoch) => (tierId === tier ? tierKey(mum.root, epoch, tier) : s.fx.keyFor(tierId, epoch));
  return { s, tier, id, ledger: () => buildLedger({ ...s.input(), keyFor, records: s.fx.recordEvents.map((event) => parseFamilyRecord(event)!) }), entry: s.fx.record.vaults.find((vault) => vault.vaultId === mum.vaultId)! };
}

it('sends all where they fit, whatever they are', () => {
  const w = world({ a: [], b: [] }), known = Array.from({ length: EPOCHS_SENT_MAX }, (_, n) => w.id(n + 1)), chosen = chooseEpochs(w.ledger(), w.tier, known, [w.id(1)]);
  expect([new Set(chosen.epochs), chosen.left]).toEqual([new Set(known), 0]);
});

it('takes the needed ones first, then one from each device in turn, newest first, then the rest', () => {
  const w = world({ a: Array.from({ length: 200 }, (_, n) => 1000 + n), b: [500, 501, 502], mum: [3] }), all = [...Array.from({ length: 100 }, (_, n) => n + 1), 500, 501, 502, ...Array.from({ length: 200 }, (_, n) => 1000 + n)];
  // While the tablets count, what they wrote under is needed like anybody's.
  expect([...w.ledger().facts.values()].filter((fact) => fact.author === A.pubkey || fact.author === B.pubkey)).toHaveLength(205);
  const counting = chooseEpochs(w.ledger(), w.tier, all.map(w.id), [w.id(50), w.id(1)]); expect(numbers(counting.epochs).slice(0, 5)).toEqual([50, 1, 1199, 1198, 1197]);
  for (const key of [A, B]) w.s.removeByIdentity('mumPhone', key, 'mum', lastBatch(w.s, key.pubkey));
  const ledger = w.ledger(), chosen = chooseEpochs(ledger, w.tier, all.map(w.id), [w.id(50), w.id(1)]), got = numbers(chosen.epochs);
  expect([got.length, chosen.left]).toEqual([256, all.length - 256]); expect(got.slice(0, 3)).toEqual([50, 1, 3]);
  const [first, second] = A.pubkey < B.pubkey ? [[1199, 1198, 1197], [502, 501, 500]] : [[502, 501, 500], [1199, 1198, 1197]];
  expect(got.slice(3, 9)).toEqual([first![0], second![0], first![1], second![1], first![2], second![2]]);
  expect(got).toContain(1000); expect(got.slice(-3)).toEqual([53, 52, 51]); expect(got).not.toContain(49);
  // The same whatever order they are known in.
  expect(chooseEpochs(ledger, w.tier, [...all].reverse().map(w.id), [w.id(50), w.id(1)])).toEqual(chosen);
});

it('never leaves out the current epoch and the first of each root', () => {
  const w = world({ a: [], b: [] }), other = `${'ab'.repeat(32)}`, config = { roots: [other], currentRoots: [], epochs: new Map([[w.tier, [{ id: w.id(7), rootFp: w.entry.rootFp }, { id: w.id(3), rootFp: w.entry.rootFp }]]]) };
  expect(neverLeftOut(w.entry, config as never, w.tier)).toEqual([w.id(7), w.id(1), w.id(1), 'e1-abababab']); expect(neverLeftOut(w.entry, null, w.tier)).toEqual([w.id(1), w.id(1), w.id(1)]);
});
