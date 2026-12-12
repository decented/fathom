import type { scenario } from './scenario';
import { newDeviceKey, readFactTags } from '../../src/lib/core/events/fact-event';
import { openFact, sealFact } from '../../src/lib/core/events/seal';
import { parseFamilyRecord } from '../../src/lib/core/family/record';
import { deviceItemId } from '../../src/lib/core/facts/fields';
import { epochId, rootFingerprint, tierKey } from '../../src/lib/core/keys/vault';
import { insecureSeededRng } from '../../src/lib/core/ports';
/** Real signed prior root record and note. Ordinary history is NOT declared here. */
export function browserSetupHistory(s: ReturnType<typeof scenario>) {
  const vault = s.fx.vaults.mum, raw = '42'.repeat(32), fp = rootFingerprint(raw), epoch = epochId(1, raw), tier = vault.tiers.private!;
  const reader = newDeviceKey(insecureSeededRng('browser-setup-historical-reader'));
  s.fact('mumPhone', 'mum', 'family', { type: 'device', item: deviceItemId(reader.pubkey), op: 'create', set: { device: reader.pubkey, label: 'Historical reader', platform: 'web' } });
  let note: ReturnType<typeof sealFact> | null = null;
  try {
    const current = s.fact(reader, 'mum', 'private', { type: 'entry', item: '93'.repeat(16), op: 'create', set: { date: '2026-10-20', mode: 'write', text: 'historical note through native camera setup' } });
    const opened = openFact(current, s.fx.keyFor); if (!opened.ok) throw Error('historical fixture current note');
    const key = tierKey(raw, epoch, tier);
    try { note = sealFact({ key: reader, tierId: tier, epochId: epoch, tierKey: key, counter: readFactTags(current)!.counter, content: opened.fact.content, createdAt: current.created_at, rng: insecureSeededRng('browser-setup-old-note') }); }
    finally { key.fill(0); }
    s.events[s.events.indexOf(current)] = note;
  } finally { reader.secretKey.fill(0); }
  if (!note) throw Error('historical fixture old note');
  const first = s.fx.recordEvents[0]!, body = JSON.parse(first.content) as { vaults: { pubkey: string; root_fp: string }[] };
  body.vaults = body.vaults.map(entry => entry.pubkey === vault.owner ? { ...entry, root_fp: fp } : entry);
  const signed = s.fx.signAs('mum', { kind: 4464, created_at: first.created_at, tags: first.tags.map(tag => [...tag]), content: JSON.stringify(body) });
  const record = parseFamilyRecord(signed); if (!record) throw Error('historical fixture signed record');
  s.fx.recordEvents[0] = signed; s.fx.records[0] = record;
  return Object.freeze({ vault: vault.vaultId, raw, fp, reference: Object.freeze({ id: note.id, event: note, tier, epoch, currentEpoch: epochId(1, vault.root), text: 'historical note through native camera setup' }) });
}
