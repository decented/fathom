import { equalBytes, fromHex, HEX32, HEX64, toHex, utf8 } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import { readFactHeader } from '../crypto/fact-cipher';
import { readFactTags } from '../events/fact-event';
import type { KeyLookup } from '../events/seal';
import { isPlainObject } from '../facts/content';
import { epochSetName, parseEpochSet } from '../keys/epoch-set';
import { epochIndexName, epochKeyName, rootKeyName, rootsIndexName } from '../keys/keyring';
import { firstEpoch, parseVaultConfig, tierNameOf } from '../keys/ring-metadata';
import { parseEpochId, tierKey } from '../keys/vault';
import { foldedConfigs } from '../keys/vault-configs';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import { DeviceSetupHistoryWork } from './device-setup-config-claims';
import { EPOCHS_KNOWN_MAX } from './epoch-choice';
import { captureEpochConfig } from './epoch-fanout-metadata';
import type { DeviceSetupProtectedRead } from './device-setup-protected-read';
import { captureDeviceSetupRootPlan } from './device-setup-root-plan';
import { captureDeviceSetupTargetRoots, DeviceSetupTargetOverlapError, inspectDeviceSetupTargetRootOverlap, type DeviceSetupTargetRoot } from './device-setup-target-overlap';

function fail(reason: DeviceSetupTargetOverlapError['reason']): never { throw new DeviceSetupTargetOverlapError(reason); }
interface Place { readonly vault: string; readonly owner: string; readonly name: string }

/** Read-only fresh protected negative knowledge and exact candidate overlap. No acceptance,
 * root installation, ordinary ring or completion authority. Caller supplies an independently
 * rooted private snapshot/whole frontier and complete held fact headers, owns the writer and
 * must re-prove its complete Store/pending/registry view after every protected callback. */
export async function captureDeviceSetupTargetKnowledge(args: {
  snapshot: Snapshot; person: string; frontier: readonly DeviceSetupTargetRoot[]; facts: readonly VerifiedEvent[];
  reader: DeviceSetupProtectedRead; scope: OpeningScope; check(): void; work?: DeviceSetupHistoryWork;
}) {
  const owner = new OpeningScope(); let active = true, complete = false;
  const current = (): void => { args.scope.check(); args.check(); args.scope.check(); if (!active) fail('invalid-local-state'); args.reader.check(); };
  const work = args.work ?? new DeviceSetupHistoryWork(current), protectedKeys = new Map<string, Uint8Array>();
  owner.defer(() => { for (const value of protectedKeys.values()) value.fill(0); protectedKeys.clear(); });
  try {
    current(); const roots = captureDeviceSetupTargetRoots(args.frontier, owner, current), snapshot = args.snapshot, person = args.person; current();
    const plans = captureDeviceSetupRootPlan(snapshot, person, work.visit), expected = new Set(plans.flatMap(plan => plan.roots.map(fp => plan.vault + ':' + fp)));
    if (plans.some(plan => plan.declaration !== null) || expected.size !== roots.length || roots.some(root => !expected.has(root.vault + ':' + root.fp))) fail('history-not-ready');
    const configs = new Map<string, unknown>(); for (const [vault, config] of foldedConfigs(snapshot)) { work.visit(); configs.set(vault, captureEpochConfig(config, current)); }
    const record = snapshot.ledger.record, familyId = record.familyId, places = new Map<string, Place>(), outsideRoots = new Set<string>(), outsideVaults = new Set<string>(), recordEpochs = new Map<string, Set<string>>();
    const addPlace = (tier: string, place: Place): void => {
      work.visit(); const previous = places.get(tier);
      if (previous && (previous.vault !== place.vault || previous.owner !== place.owner || previous.name !== place.name)) fail('history-not-ready'); places.set(tier, place);
    };
    for (const historical of snapshot.records) for (const vault of historical.vaults) {
      work.visit(); if (!plans.some(plan => plan.vault === vault.vaultId && plan.owner === vault.pubkey)) { outsideVaults.add(vault.vaultId); outsideRoots.add(rootKeyName(vault.vaultId, vault.rootFp)); }
      for (const [name, tier] of Object.entries(vault.tiers)) {
        addPlace(tier, Object.freeze({ vault: vault.vaultId, owner: vault.pubkey, name: tierNameOf(name) }));
        let epochs = recordEpochs.get(tier); if (!epochs) recordEpochs.set(tier, epochs = new Set()); epochs.add(firstEpoch(vault.rootFp));
      }
    }
    const configEpochs = new Map<string, readonly string[]>();
    for (const [tier, place] of places) {
      work.visit(); const vault = record.vaults.find(vault => vault.vaultId === place.vault && vault.pubkey === place.owner);
      if (!vault) continue;
      const config = parseVaultConfig(configs.get(place.vault), place.vault, new Set(Object.values(vault.tiers)), { HEX64, isPlainObject, parseEpochId });
      configEpochs.set(tier, Object.freeze((config?.epochs.get(tier) ?? []).map(epoch => epoch.id)));
    }
    if (!Array.isArray(args.facts) || args.facts.length > 16384) fail('scope-too-large');
    const seenEpochs = new Map<string, Set<string>>(), count = args.facts.length;
    for (let index = 0; index < count; index++) {
      work.visit(); const property = Object.getOwnPropertyDescriptor(args.facts, String(index)); if (!property || !Object.hasOwn(property, 'value')) fail('invalid-local-state');
      const tags = readFactTags(property.value as VerifiedEvent); current(); if (!tags) continue;
      let epoch: string; try { epoch = readFactHeader((property.value as VerifiedEvent).content).epochId; } catch { continue; }
      let epochs = seenEpochs.get(tags.tierId); if (!epochs) seenEpochs.set(tags.tierId, epochs = new Set()); epochs.add(epoch);
    }
    current(); if (args.facts.length !== count) fail('invalid-local-state');
    const reader = args.reader, get = reader.get; current();
    const list = async (name: string, maximum: number): Promise<readonly string[]> => {
      const raw = await get.call(reader, name); current(); if (raw === null) return [];
      try {
        if (raw.length > 65536) fail('scope-too-large'); let value: unknown, encoded: Uint8Array | null = null;
        try { const text = new TextDecoder('utf-8', { fatal: true }).decode(raw); encoded = utf8(text); if (!equalBytes(raw, encoded)) fail('invalid-local-state'); value = JSON.parse(text); }
        catch (error) { if (error instanceof DeviceSetupTargetOverlapError) throw error; fail('invalid-local-state'); }
        finally { encoded?.fill(0); }
        if (!Array.isArray(value)) fail('invalid-local-state'); if (value.length > maximum) fail('scope-too-large');
        const result: string[] = []; for (const entry of value) { work.visit(); if (typeof entry !== 'string') fail('invalid-local-state'); result.push(entry); }
        return Object.freeze(result);
      } finally { raw.fill(0); }
    };
    for (const vault of outsideVaults) if ((await list(rootsIndexName(vault), 16384)).length) fail('history-not-ready');
    for (const name of outsideRoots) { const raw = await get.call(reader, name); current(); try { if (raw !== null) fail('history-not-ready'); } finally { raw?.fill(0); } }
    const presence = await inspectDeviceSetupTargetRootOverlap({ frontier: roots, reader, scope: args.scope, check: current }); current();
    const knownRoots = roots.filter(root => presence.some(value => value.vault === root.vault && value.fp === root.fp && value.present));
    for (const [tier, place] of places) {
      work.visit(); const epochs = new Set<string>();
      const add = (epoch: string): void => { work.visit(); if (!parseEpochId(epoch)) fail('invalid-local-state'); if (!epochs.has(epoch) && epochs.size >= EPOCHS_KNOWN_MAX) fail('scope-too-large'); epochs.add(epoch); };
      const candidateRoots = roots.filter(root => root.vault === place.vault);
      for (const epoch of recordEpochs.get(tier) ?? []) add(epoch);
      for (const root of candidateRoots) add(firstEpoch(root.fp));
      for (const epoch of configEpochs.get(tier) ?? []) add(epoch);
      for (const epoch of await list(epochIndexName(tier), EPOCHS_KNOWN_MAX)) add(epoch);
      for (const epoch of seenEpochs.get(tier) ?? []) add(epoch);
      const rawCapsule = await get.call(reader, epochSetName(tier)); current(); let capsule: ReturnType<typeof parseEpochSet> | null = null;
      try {
        if (rawCapsule !== null) capsule = parseEpochSet(rawCapsule, { familyId, recipientPerson: person, vaultOwner: place.owner,
          vaultId: place.vault, tierId: tier, tierClass: place.name }, { HEX32, HEX64, isPlainObject, parseEpochId });
      } finally { rawCapsule?.fill(0); }
      for (const epoch of Object.keys(capsule?.epochs ?? {})) add(epoch);
      for (const epoch of epochs) {
        const name = epochKeyName(tier, epoch), raw = await get.call(reader, name); current(); let expectedKey: Uint8Array | null = null, capsuleKey: Uint8Array | null = null;
        try {
          const root = candidateRoots.find(root => root.fp.slice(0, 8) === parseEpochId(epoch)!.fp8); if (root) expectedKey = tierKey(toHex(root.bytes), epoch, tier);
          if (capsule?.epochs[epoch]) capsuleKey = fromHex(capsule.epochs[epoch]!, 32);
          if (raw && expectedKey && !equalBytes(raw, expectedKey) || capsuleKey && expectedKey && !equalBytes(capsuleKey, expectedKey) || raw && capsuleKey && !equalBytes(raw, capsuleKey)) fail('key-conflict');
          const held = raw ?? capsuleKey; if (held) { const copy = new Uint8Array(32); Uint8Array.prototype.set.call(copy, held); protectedKeys.set(name, copy); }
        } finally { raw?.fill(0); expectedKey?.fill(0); capsuleKey?.fill(0); }
      }
    }
    const keyFor: KeyLookup = (tier, epoch) => {
      current(); const place = places.get(tier), parsed = parseEpochId(epoch); if (!place || !parsed) return null;
      const root = knownRoots.find(root => root.vault === place.vault && root.fp.slice(0, 8) === parsed.fp8), raw = protectedKeys.get(epochKeyName(tier, epoch));
      let derived: Uint8Array | null = null;
      try { if (root) derived = tierKey(toHex(root.bytes), epoch, tier); if (raw && derived && !equalBytes(raw, derived)) fail('key-conflict'); const value = derived ?? (raw ? new Uint8Array(raw) : null); derived = null; return value; }
      finally { derived?.fill(0); }
    };
    current(); complete = true;
    return Object.freeze({ presence, keyFor, check: current, close() { if (!active) return; active = false; owner.cancel(); } });
  } finally { if (!complete) { active = false; owner.cancel(); } }
}
