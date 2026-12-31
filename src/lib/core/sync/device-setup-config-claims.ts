import { HEX64 } from '../bytes';
import { authorityFor } from '../facts/authority';
import { isPlainObject } from '../facts/content';
import { applySet } from '../facts/fold';
import { traceFoldItem, type FoldTransition } from '../facts/fold-history';
import { compareFacts } from '../facts/order';
import { tierNameOf } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';
import { foldedConfigItems, type ConfigItemView } from '../keys/vault-configs';
import type { Ledger, LedgerFact } from '../model/ledger';
import { authorityContextOf, itemKey } from '../model/model';
import { EPOCHS_KNOWN_MAX } from './epoch-choice';

export class DeviceSetupConfigClaimsError extends Error {
  constructor(readonly reason: 'invalid-local-state' | 'scope-too-large') { super(reason); }
}
function invalid(): never { throw new DeviceSetupConfigClaimsError('invalid-local-state'); }
function large(): never { throw new DeviceSetupConfigClaimsError('scope-too-large'); }

export const DEVICE_SETUP_HISTORY_WORK = 16384;

/** The most a new device's proof of its set-up packet may do (02 §3), worked out from what a packet may hold, 16,384 wires and 8 MiB (`captureDeviceSetupIngressBatch`), and not from a family's size.
 * - Each round of a closure reads every row about ten times (two trials that each read the rows and then their ledger, the closing check, the trial of the replay, its witness), and the closure runs
 *   twice: 21 for each row and round, measured with one round and with four. A round finds the roots the round before made readable. The signed records name nearly every root at the start, and the
 *   trial on the installed keys takes at most four rounds, so 8 are allowed.
 * - Each of those trials, three a round, also walks every configuration change again, at about 20 for each root or epoch the change lists. A listed one takes at least 100 bytes of wire. An eighth of
 *   the packet, 1 MiB, may be such changes: four vaults that have each changed root about 25 times. That is what the new device takes: the existing one, whose bound is smaller, may refuse such a family first.
 * So the most rows and that much configuration pass together. A packet past it is refused, `scope-too-large`: more likely broken or hostile than a family's, since the changes would have to be most of
 * it. Every trial is charged before it runs, so such a packet still ends. */
const TARGET_ROWS = 16384, TARGET_ROUNDS = 8, TARGET_CONFIG_BYTES = 1024 * 1024;
export const DEVICE_SETUP_TARGET_HISTORY_WORK = 21 * TARGET_ROWS * TARGET_ROUNDS + (TARGET_CONFIG_BYTES / 100 | 0) * 20 * (2 * 3 * TARGET_ROUNDS);
/** An existing device reads its whole store on every trial, and a closure runs at least two, with about ten readings of each row a round: enough for about 6 rounds over the most rows a source may hold (02 §3).
 * It is met well before the new device's bound above: a device with 40 past roots and 100 batches, each root found only through the one before, refused here. A family's signed records name nearly every root at the start. */
export const DEVICE_SETUP_SOURCE_HISTORY_WORK = 1 << 20;
/** The same object spans every closure round; repeated work is never reset by another trial. */
export class DeviceSetupHistoryWork {
  private occurrences = 0;
  private exhausted = false;
  constructor(private readonly current: () => void, private readonly limit = DEVICE_SETUP_HISTORY_WORK) {}
  check(): void { this.current(); if (this.exhausted) large(); }
  charge(count: number): void {
    this.check(); if (!Number.isSafeInteger(count) || count < 0) invalid();
    if (count > this.limit - this.occurrences) { this.exhausted = true; large(); } this.occurrences += count;
  }
  readonly visit = (): void => { this.charge(1); };
}
export interface DeviceSetupConfigClaim {
  readonly vault: string; readonly owner: string; readonly fp: string;
  readonly item: string; readonly field: 'roots' | 'tiers'; readonly carrier: string;
  readonly association: string; readonly selectedBy: string;
}
interface View extends ConfigItemView {
  readonly key: string; readonly item: string; readonly type: 'vault.config'; readonly vaultOwner: string;
  readonly result: { readonly state: { readonly fields: Record<string, unknown>; readonly tombstoned: boolean } };
  readonly provenance: ReadonlyMap<string, string>;
}
const RELEVANT = ['vault', 'roots', 'tiers'] as const;

/** Canonical selected configuration history only. Returned claims still need rooted carrier decryption
 * and complete ordinary authority/dependency revalidation before they may expand a root frontier. */
export function captureDeviceSetupConfigClaims(args: {
  ledger: Ledger; scopes: readonly { vault: string; owner: string }[]; work: DeviceSetupHistoryWork;
}): readonly DeviceSetupConfigClaim[] {
  const { ledger, scopes, work } = args; work.check();
  if (scopes.length > 64) large();
  const vaults = new Set<string>(), entries = new Map<string, Ledger['record']['vaults'][number]>();
  for (const entry of ledger.record.vaults) {
    work.visit(); const key = entry.vaultId + ':' + entry.pubkey;
    if (entries.has(key)) invalid(); entries.set(key, entry);
  }
  const scoped = new Map(scopes.map(scope => [scope.vault, scope])), tierNames = new Map<string, Map<string, string>>();
  for (const scope of scopes) {
    work.visit();
    const entry = entries.get(scope.vault + ':' + scope.owner);
    if (vaults.has(scope.vault) || !entry) invalid();
    vaults.add(scope.vault);
    const names = new Map<string, string>();
    for (const [name, tier] of Object.entries(entry.tiers)) { work.visit(); if (names.has(tier)) invalid(); names.set(tier, name); }
    tierNames.set(scope.vault, names);
  }
  const owners = new Set(scopes.map(scope => scope.owner)), groups = new Map<string, LedgerFact[]>();
  for (const fact of ledger.facts.values()) {
    work.visit(); if (fact.content.type !== 'vault.config' || !owners.has(fact.vaultOwner)) continue;
    const key = itemKey(fact.vaultOwner, fact.content.item, 'vault.config');
    let group = groups.get(key); if (!group) groups.set(key, group = []); group.push(fact);
  }
  const transitions: { key: string; owner: string; delta: FoldTransition }[] = [];
  for (const [key, facts] of groups) {
    const owner = facts[0]!.vaultOwner, tiers = new Map(facts.map(fact => [fact.id, fact.tierName]));
    traceFoldItem(facts.map(fact => ({ id: fact.id, author: fact.author, content: fact.content })), (fact, op, state) => {
      work.visit(); return authorityFor(authorityContextOf(ledger, owner, tiers.get(fact.id)!))(fact, op, state);
    }, delta => {
      work.visit();
      if (delta.op !== 'create' && delta.op !== 'replace' && delta.op !== 'edit') invalid();
      if (delta.op === 'edit' && !RELEVANT.some(field => delta.set && Object.hasOwn(delta.set, field))) return;
      transitions.push({ key, owner, delta });
    }, work.visit);
  }
  transitions.sort((a, b) => compareFacts({ l: a.delta.l, id: a.delta.id }, { l: b.delta.l, id: b.delta.id }));
  const views = new Map<string, View>(), previous = new Map<string, { key: string; trigger: string }>();
  const buckets = new Map<string, Map<string, View>>();
  const claims: DeviceSetupConfigClaim[] = [];
  for (const { key, owner, delta } of transitions) {
    work.visit(); const before = views.get(key), set: Record<string, unknown> = Object.create(null);
    for (const field of RELEVANT) if (delta.set && Object.hasOwn(delta.set, field)) set[field] = delta.set[field];
    const reset = delta.op === 'create' || delta.op === 'replace';
    const fields = applySet(reset ? {} : before?.result.state.fields ?? {}, set);
    const provenance = new Map(reset ? [] : before?.provenance ?? []);
    for (const field of RELEVANT) if (Object.hasOwn(set, field)) { if (set[field] === null) provenance.delete(field); else provenance.set(field, delta.id); }
    const view: View = { key, item: delta.item, type: 'vault.config', vaultOwner: owner, result: { state: { fields, tombstoned: false } }, provenance };
    views.set(key, view);
    const affected = new Set<string>(), oldVault = before?.result.state.fields.vault;
    if (typeof oldVault === 'string' && scoped.has(oldVault)) { buckets.get(oldVault)?.delete(key); affected.add(oldVault); }
    const newVault = fields.vault;
    if (typeof newVault === 'string' && scoped.get(newVault)?.owner === owner) {
      let bucket = buckets.get(newVault); if (!bucket) buckets.set(newVault, bucket = new Map()); bucket.set(key, view); affected.add(newVault);
    }
    for (const vault of affected) {
      const scope = scoped.get(vault)!, bucket = buckets.get(vault) ?? new Map<string, View>();
      // Charge an upper bound on all key/record positions visited by the unchanged selector.
      work.charge(1 + bucket.size * (ledger.record.vaults.length + 3));
      const selected = foldedConfigItems({ records: [ledger.record], model: { items: bucket } });
      work.visit(); const winner = selected.get(scope.vault), prior = previous.get(scope.vault);
      if (!winner) { previous.delete(scope.vault); continue; }
      if (winner.vaultOwner !== scope.owner) invalid();
      const changed = prior?.key !== winner.key || winner.key === key && (reset || Object.hasOwn(set, 'vault'));
      const trigger = changed ? delta.id : prior!.trigger;
      previous.set(scope.vault, { key: winner.key, trigger });
      if (!changed && winner.key !== key) continue;
      const state = winner.result.state.fields, association = winner.provenance.get('vault'); if (!association) invalid();
      const add = (fp: string, field: 'roots' | 'tiers'): void => {
        work.visit(); const carrier = winner.provenance.get(field); if (!carrier) invalid();
        claims.push(Object.freeze({ vault: scope.vault, owner: scope.owner, fp, item: winner.item, field, carrier, association, selectedBy: trigger }));
      };
      if (Object.hasOwn(state, 'roots')) {
        if (!isPlainObject(state.roots)) invalid(); const roots = Object.keys(state.roots); if (roots.length > 256) large();
        for (const fp of roots) {
          work.visit(); const info = state.roots[fp];
          if (fp.length !== 64 || !HEX64.test(fp) || !isPlainObject(info) || Object.hasOwn(info, 'current') && typeof info.current !== 'boolean') invalid();
          add(fp, 'roots');
        }
      }
      if (Object.hasOwn(state, 'tiers')) {
        if (!isPlainObject(state.tiers)) invalid(); const tiers = Object.entries(state.tiers); if (tiers.length > 256) large();
        for (const [tier, info] of tiers) {
          work.visit(); const name = tierNames.get(scope.vault)!.get(tier); if (!name) continue;
          // A calendar audience's config names itself `a:<tier>` (calendar-audience.ts) and the root plan's baseline `audience`: compare classes, as the root plan does.
          if (!isPlainObject(info) || Object.hasOwn(info, 'name') && (typeof info.name !== 'string' || tierNameOf(info.name) !== tierNameOf(name))) invalid();
          if (!Object.hasOwn(info, 'epochs')) continue;
          if (!Array.isArray(info.epochs)) invalid(); if (info.epochs.length > EPOCHS_KNOWN_MAX) large();
          for (const epoch of info.epochs) {
            work.visit(); if (!isPlainObject(epoch) || typeof epoch.id !== 'string' || typeof epoch.root_fp !== 'string'
              || epoch.root_fp.length !== 64 || !HEX64.test(epoch.root_fp) || parseEpochId(epoch.id)?.fp8 !== epoch.root_fp.slice(0, 8)) invalid(); add(epoch.root_fp, 'tiers');
          }
        }
      }
    }
  }
  work.check(); return Object.freeze(claims);
}
