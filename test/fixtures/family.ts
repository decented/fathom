import { toHex } from '../../src/lib/core/bytes';
import { type VerifiedEvent, verifySignedEvent } from '../../src/lib/core/events/event';
import { type DeviceKey, newDeviceKey } from '../../src/lib/core/events/fact-event';
import { type KeyLookup, sealFact } from '../../src/lib/core/events/seal';
import type { TierName } from '../../src/lib/core/facts/authority';
import type { FactContent } from '../../src/lib/core/facts/content';
import { type FamilyRecord, parseFamilyRecord } from '../../src/lib/core/family/record';
import { epochId, rootFingerprint, tierKey } from '../../src/lib/core/keys/vault';
import { type EventTemplate, insecureSeededRng } from '../../src/lib/core/ports';
import { signDeterministic } from '../deterministic-sign';

export type PersonName = 'mum' | 'dad' | 'sam' | 'ada';
export type DeviceName = 'mumPhone' | 'dadPhone' | 'samPhone' | 'tabletSam' | 'tabletAda';

export interface Person {
  name: PersonName;
  key: DeviceKey;
  pubkey: string;
}

export interface FixtureVault {
  owner: string;
  vaultId: string;
  root: string;
  tiers: Partial<Record<TierName, string>>;
}

export interface Fixture {
  people: Record<PersonName, Person>;
  devices: Record<DeviceName, DeviceKey>;
  ownerOfDevice: Record<DeviceName, PersonName>;
  vaults: Record<PersonName, FixtureVault>;
  familyId: string;
  recordEvents: VerifiedEvent[];
  records: FamilyRecord[];
  recordEvent: VerifiedEvent;
  record: FamilyRecord;
  keyFor: KeyLookup;
  tierIndex(tierId: string): { vaultOwner: string; tierName: TierName } | null;
  seal(device: DeviceName, owner: PersonName, tier: TierName, content: Omit<FactContent, 'v'>, counter: number): VerifiedEvent;
  sealWith(key: DeviceKey, owner: PersonName, tier: TierName, content: Omit<FactContent, 'v'>, counter: number, createdAt?: number): VerifiedEvent;
  signAs(person: PersonName, t: EventTemplate): VerifiedEvent;
}

const CREATED_AT = 1_700_000_000;

/** The spec 16 §1 fixture family, built from fixed seeds. */
/** `noLink`: guardian links (4465) the record leaves out, as [child, guardian] pairs (a guardian of the family without a link from that child). */
/**
 * `audience`: the record also carries a calendar audience (an `a:<tier id>` tier in mum's vault), written by the builder a test passes, normally the calendar's own
 * `audienceRecordContent`; `vaults.mum.tiers.audience` is its tier id. It's passed in because this fixture must not import app code: that would load the core's `pipeline/save`
 * eagerly for every test using the fixture, and `session-save-loading.test.ts` relies on that module loading lazily.
 */
export function makeFixtureFamily(opts: { offline?: boolean; /** The vault's first root, where a test needs a certain one. */ roots?: Partial<Record<PersonName, string>>; noLink?: readonly (readonly [PersonName, PersonName])[]; audience?: (prev: VerifiedEvent, owner: string, tierId: string) => string; /** Whose vault has the audience: mum's, if not said. */ audienceOf?: 'mum' | 'dad' } = {}): Fixture {
  const rng = insecureSeededRng('fixture-family-v1');
  const person = (name: PersonName): Person => {
    const key = newDeviceKey(rng);
    return { name, key, pubkey: key.pubkey };
  };
  const people = { mum: person('mum'), dad: person('dad'), sam: person('sam'), ada: person('ada') };
  const devices = {
    mumPhone: newDeviceKey(rng),
    dadPhone: newDeviceKey(rng),
    samPhone: newDeviceKey(rng),
    tabletSam: newDeviceKey(rng),
    tabletAda: newDeviceKey(rng),
  };
  const ownerOfDevice: Record<DeviceName, PersonName> = {
    mumPhone: 'mum',
    dadPhone: 'dad',
    samPhone: 'sam',
    tabletSam: 'sam',
    tabletAda: 'ada',
  };
  const vault = (p: Person, tierNames: TierName[]): FixtureVault => ({
    owner: p.pubkey,
    vaultId: toHex(rng.bytes(16)),
    root: toHex(rng.bytes(32)),
    tiers: Object.fromEntries(tierNames.map((t) => [t, toHex(rng.bytes(16))])),
  });
  const vaults = {
    mum: vault(people.mum, ['private', 'family']),
    dad: vault(people.dad, ['private', 'family']),
    sam: vault(people.sam, ['own', 'keepers']),
    ada: vault(people.ada, ['own', 'keepers']),
  };
  for (const [name, root] of Object.entries(opts.roots ?? {}) as [PersonName, string][]) vaults[name].root = root;
  const familyId = toHex(rng.bytes(16));

  const signAs = (name: PersonName, t: EventTemplate): VerifiedEvent => signDeterministic(t, people[name].key.secretKey);
  const link = (child: PersonName, guardian: PersonName) =>
    signAs(child, {
      kind: 4465,
      created_at: CREATED_AT,
      tags: [
        ['p', people[guardian].pubkey],
        ['app', 'fathom'],
        ['family', familyId],
      ],
      content: '',
    });

  const links = (child: PersonName, guardians: PersonName[]) => guardians.filter((g) => !(opts.noLink ?? []).some(([c, gd]) => c === child && gd === g)).map((g) => link(child, g));
  const base = {
    v: 1,
    family_id: familyId,
    storage: opts.offline ? { mode: 1 } : { mode: 2, relays: ['wss://relay.example'], media: ['https://media.example'] },
    managing: people.mum.pubkey,
    guardians: [
      { pubkey: people.mum.pubkey, name: 'Mum', colour: 'blue' },
      { pubkey: people.dad.pubkey, name: 'Dad', colour: 'green' },
    ],
    children: [
      { pubkey: people.sam.pubkey, name: 'Sam', birth: '2016-04', colour: 'teal', links: links('sam', ['mum', 'dad']) },
      { pubkey: people.ada.pubkey, name: 'Ada', birth: '2020-09', colour: 'orange', links: links('ada', ['mum', 'dad']) },
    ],
    vaults: (Object.keys(vaults) as PersonName[]).map((n) => ({
      pubkey: vaults[n].owner,
      vault_id: vaults[n].vaultId,
      root_fp: rootFingerprint(vaults[n].root),
      root_n: 1,
      tiers: vaults[n].tiers,
    })),
  };
  const directory = {
    [people.mum.pubkey]: [devices.mumPhone.pubkey],
    [people.dad.pubkey]: [devices.dadPhone.pubkey],
    [people.sam.pubkey]: [devices.samPhone.pubkey, devices.tabletSam.pubkey],
    [people.ada.pubkey]: [devices.tabletAda.pubkey],
  };
  const recordEvents = [
    signAs('mum', { kind: 4464, created_at: CREATED_AT, tags: [], content: JSON.stringify({ ...base, version: 1 }) }),
    signAs('mum', { kind: 4464, created_at: CREATED_AT, tags: [], content: JSON.stringify({ ...base, version: 2, devices: directory }) }),
  ];
  if (opts.audience) {
    const id = toHex(rng.bytes(16)), whose = opts.audienceOf ?? 'mum';
    recordEvents.push(signAs('mum', { kind: 4464, created_at: CREATED_AT, tags: [], content: opts.audience(recordEvents[1]!, people[whose].pubkey, id) }));
    vaults[whose].tiers.audience = id;
  }
  const records: FamilyRecord[] = recordEvents.map((e) => {
    const r = parseFamilyRecord(e);
    if (!r) throw new Error('fixture: family record did not parse');
    return r;
  });
  const recordEvent = recordEvents.at(-1)!;
  const record = records.at(-1)!;

  const tierRows: { tierId: string; vaultOwner: string; tierName: TierName; root: string }[] = [];
  for (const v of Object.values(vaults)) {
    for (const [tierName, tierId] of Object.entries(v.tiers) as [TierName, string][]) {
      tierRows.push({ tierId, vaultOwner: v.owner, tierName, root: v.root });
    }
  }
  const keyFor: KeyLookup = (tierId, epoch) => {
    const row = tierRows.find((r) => r.tierId === tierId);
    if (!row || epoch !== epochId(1, row.root)) return null;
    return tierKey(row.root, epoch, tierId);
  };
  const tierIndex = (tierId: string) => {
    const row = tierRows.find((r) => r.tierId === tierId);
    return row ? { vaultOwner: row.vaultOwner, tierName: row.tierName } : null;
  };
  // One shared stream: calling order changes the sealed bytes, never their validity.
  const sealRng = insecureSeededRng('fixture-seal-v1');
  const sealWith = (key: DeviceKey, owner: PersonName, tier: TierName, c: Omit<FactContent, 'v'>, counter: number, createdAt = CREATED_AT) => {
    const v = vaults[owner];
    const tierId = v.tiers[tier];
    if (!tierId) throw new Error(`fixture: ${owner} has no ${tier} tier`);
    const epoch = epochId(1, v.root);
    const sealed = sealFact({
      key,
      tierId,
      epochId: epoch,
      tierKey: tierKey(v.root, epoch, tierId),
      content: { v: 1, ...c },
      counter,
      createdAt,
      rng: sealRng,
    });
    // sealFact's signature uses fresh randomness; re-sign the same fields deterministically (same id).
    return signDeterministic({ kind: sealed.kind, created_at: sealed.created_at, tags: sealed.tags, content: sealed.content }, key.secretKey);
  };
  const seal = (device: DeviceName, owner: PersonName, tier: TierName, c: Omit<FactContent, 'v'>, counter: number) =>
    sealWith(devices[device], owner, tier, c, counter);

  return { people, devices, ownerOfDevice, vaults, familyId, recordEvents, records, recordEvent, record, keyFor, tierIndex, seal, sealWith, signAs };
}
