import type { SignQueue } from '../batches/sign-queue';
import { carriedIdentityRemoval, KIND_DEVICE_REMOVAL, parseRemovalEvent } from '../bindings/bindings';
import { HEX64 } from '../bytes';
import { readFactHeader } from '../crypto/fact-cipher';
import { trustStored, type VerifiedEvent, verifySignedEvent } from '../events/event';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { FactContent } from '../facts/content';
import { deviceItemId } from '../facts/fields';
import { allowedSigners, familyViewOf } from '../family/record';
import { firstEpoch } from '../keys/ring-metadata';
import { parseEpochId } from '../keys/vault';
import type { EventTemplate, IdentitySigner, Locks } from '../ports';
import type { Store } from '../store/store';
import type { Snapshot } from './rebuild';
import type { SaveManyResult, SaveRequest } from './save';

// A removal everybody can read who could take the device for live (spec 02 §4, 04 §6). A phone takes a device for live only once it has opened the fact that binds it, so it holds the key of the
// epoch that fact lies under, whatever it missed since. The identity's removal (4469) is therefore also saved under every epoch such a fact lies under. It applies wherever it is carried.

/** The facts that bind a device lie under few epochs; more than this many are never written for. */
const MAX_BINDING_EPOCHS = 32;
/** A removal to confirm: whose device it is, and the cut the removal names (`<n>:<batch id>` or `0`). */
export interface RemovalToConfirm { readonly device: string; readonly person: string; readonly cut: string }
export type ConfirmRemovalsResult = { ok: true; saved: number } | { ok: false; reason: 'not-writer' | 'waiting-for-signer' | 'signer-refused' | 'not-allowed' | 'not-saved'; detail?: string; /** Of several, some were refused and others not answered yet. */ mixed?: true };

type Wire = { readonly id: string; readonly wire: string };
const cutN = (cut: string): number => (cut === '0' ? 0 : Number.parseInt(cut, 10));
/** spec 02 §4: kind 4469, tags `p`, `cut`, `app` = `fathom` (that order), content "". */
export const removalTemplate = (device: string, cut: string, createdAt: number): EventTemplate => ({ kind: KIND_DEVICE_REMOVAL, created_at: createdAt, tags: [['p', device], ['cut', cut], ['app', 'fathom']], content: '' });
const widestTier = (snap: Snapshot, person: string): 'own' | 'family' => (familyViewOf(snap.ledger.record).children.has(person) ? 'own' : 'family');

/** The opened `device` facts about `device` in its person's widest tier, with the epoch each lies under. */
function deviceFacts(snap: Snapshot, rows: Iterable<Wire>, device: string, person: string): { id: string; author: string; epochId: string; content: FactContent }[] {
  const tier = snap.ledger.record.vaults.find((v) => v.pubkey === person)?.tiers[widestTier(snap, person)], item = deviceItemId(device), out = [];
  for (const row of rows) {
    const content = snap.ledger.openedContent.get(row.id);
    if (content?.type !== 'device' || content.item !== item) continue;
    const event = trustStored(parseWire(row.wire));
    if (event?.kind !== KIND_FACT || readFactTags(event)?.tierId !== tier) continue;
    out.push({ id: row.id, author: event.pubkey, epochId: readFactHeader(event.content).epochId, content });
  }
  return out;
}

/**
 * The epochs a fact that could bind `device` to `person` lies under, the one that binds it here first. A fact the device wrote about itself counts only if it binds it here; any other counts
 * even where it doesn't apply here, because a phone that has missed something may still go by it.
 */
export function bindingEpochs(snap: Snapshot, rows: Iterable<Wire>, device: string, person: string): string[] {
  const bound = snap.ledger.devices.get(device)?.bindingFactId;
  const facts = deviceFacts(snap, rows, device, person).filter((f) => f.id === bound || f.content.op === 'create' && f.author !== device);
  return [...new Set(facts.sort((a, b) => Number(b.id === bound) - Number(a.id === bound) || (a.id < b.id ? -1 : 1)).map((f) => f.epochId))].slice(0, MAX_BINDING_EPOCHS);
}

/**
 * The epoch a new device of `person` introduces itself under when it takes over from earlier ones (spec 02 §2, 04 §6): the oldest one that one of those was introduced under, whether it is still in use or
 * removed, so that whoever could read that reads this too. A phone gives its keys only to a device whose introduction it can read, and takes them only from such a one, so under a newer key two phones could
 * wait for each other for good. Where none of theirs can be read here, the oldest epoch of the tier that is held; null where that isn't known, and then it is the newest, as for any fact. Epochs go by the
 * order in which the record named their roots, then by number.
 */
export function introductionEpoch(snap: Snapshot, rows: readonly Wire[], person: string, held: (epoch: string) => boolean): string | null {
  const roots = [...new Set(snap.records.flatMap((r) => r.vaults.filter((v) => v.pubkey === person).map((v) => v.rootFp)))];
  const oldest = (epochs: readonly string[]): string | null => {
    const age = (epoch: string): [number, number] => { const { n, fp8 } = parseEpochId(epoch)!, at = roots.findIndex((fp) => fp.startsWith(fp8)); return [at < 0 ? roots.length : at, n]; };
    return epochs.filter(held).sort((a, b) => { const [x, y] = [age(a), age(b)]; return x[0] - y[0] || x[1] - y[1]; })[0] ?? null;
  };
  return oldest([...snap.ledger.devices].flatMap(([d, b]) => b.person !== person ? [] : deviceFacts(snap, rows, d, person).filter((f) => f.id === b.bindingFactId).map((f) => f.epochId))) ?? oldest(roots.map(firstEpoch));
}

/** The save that carries the signed removal `event` under each of `epochs`. */
export const readableCopies = (person: string, tierName: 'own' | 'family', event: VerifiedEvent, device: string, cut: string, epochs: readonly string[]): SaveRequest[] => epochs.map((epochId) => ({
  vaultOwner: person, tierName, epochId, content: { type: 'device', item: deviceItemId(device), op: 'edit', set: { removal: { by: 'identity', cut, event: JSON.parse(wireJson(event)) as unknown } } },
}));

export interface ConfirmRemovalsDeps {
  store: Store; locks: Locks; writeLock: string; queue: SignQueue; signer: IdentitySigner;
  open(): boolean; snapshot(): Snapshot | null; nowSeconds(): number;
  save(reqs: readonly SaveRequest[]): Promise<SaveManyResult>;
  /** Keeps removals just signed, apart from the facts (02 §4), with the write lock held. All in one step: one of them can cancel what another confirms. */
  keep(events: readonly VerifiedEvent[]): Promise<void>;
}

/** The identity's removals of `device` that hold, with the epochs a copy of each lies under: none for one that is only kept (02 §4), which is then not signed again. */
function heldRemovals(snap: Snapshot, facts: ReturnType<typeof deviceFacts>, device: string, person: string): { event: VerifiedEvent; cut: string; under: Set<string> }[] {
  const signers = allowedSigners(snap.ledger.record, person), by = new Map<string, { event: VerifiedEvent; cut: string; under: Set<string> }>();
  for (const kept of snap.ledger.removals) if (kept.device === device && signers.has(kept.signer)) by.set(kept.event.id, { event: kept.event, cut: kept.cut, under: new Set() });
  for (const fact of facts) {
    const carried = carriedIdentityRemoval(fact.content, (raw, d) => parseRemovalEvent(raw, d));
    if (!carried || carried.device !== device || !signers.has(carried.signer)) continue;
    const event = verifySignedEvent((fact.content.set!.removal as { event: unknown }).event)!;
    const had = by.get(event.id) ?? { event, cut: carried.cut, under: new Set<string>() };
    had.under.add(fact.epochId); by.set(event.id, had);
  }
  return [...by.values()].sort((a, b) => cutN(a.cut) - cutN(b.cut));
}

/** Whether the identity's removal of a device lies under every epoch it has to. False too while the signature is missing. */
export async function removalReadable(snap: Snapshot, store: Store, device: string, person: string): Promise<boolean> {
  const { events, parked } = await store.readAll(), rows = [...events, ...parked], need = bindingEpochs(snap, rows, device, person);
  return heldRemovals(snap, deviceFacts(snap, rows, device, person), device, person).some((r) => need.every((epoch) => r.under.has(epoch)));
}

/**
 * Has the person's identity (for a child's device, this linked guardian's) sign each removal that isn't signed yet, and saves it under every epoch it has to lie under. All of them in one save:
 * confirming one device's removal cancels what that device itself removed (02 §4 rule 2), so what stays removed is stored with it. Safe to repeat: a signature held is used again and a copy
 * that is there isn't written twice. `again`: the person asks, so a request they refused before is made once more. `together`: none of them counts before all are signed, so none cancels what is still
 * waiting for its signature.
 */
export async function confirmRemovals(deps: ConfirmRemovalsDeps, wanted: readonly RemovalToConfirm[], again = true, together = false): Promise<ConfirmRemovalsResult> {
  const { store, queue, signer } = deps, idOf = (w: RemovalToConfirm): string => `readable-removal:${w.device}:${w.cut}:${signer.pubkey}`;
  if (!wanted.every((w) => HEX64.test(w.device) && HEX64.test(w.person))) return { ok: false, reason: 'not-allowed' };
  type Plan = { wanted: RemovalToConfirm; held: { event: VerifiedEvent; cut: string; under: Set<string> } | null; epochs: string[] };
  const look = async (): Promise<{ snap: Snapshot; plans: Plan[] } | null> => {
    const snap = deps.open() ? deps.snapshot() : null;
    if (!snap) return null;
    const { events, parked } = await store.readAll(), rows = [...events, ...parked];
    return { snap, plans: wanted.map((w) => ({ wanted: w, epochs: bindingEpochs(snap, rows, w.device, w.person),
      held: heldRemovals(snap, deviceFacts(snap, rows, w.device, w.person), w.device, w.person).find((r) => cutN(r.cut) <= cutN(w.cut)) ?? null })) };
  };
  const queued = await deps.locks.withLock(deps.writeLock, async (): Promise<ConfirmRemovalsResult | string[]> => {
    const at = await look();
    if (!at) return { ok: false, reason: 'not-writer' };
    const ids: string[] = [];
    for (const { wanted: w, held } of at.plans) {
      if (held) continue;
      if (!allowedSigners(at.snap.ledger.record, w.person).has(signer.pubkey)) return { ok: false, reason: 'not-allowed' };
      if (again && (await queue.get(idOf(w)))?.state === 'rejected') await queue.forget(idOf(w));
      await queue.enqueue(idOf(w), 'Remove a device', removalTemplate(w.device, w.cut, deps.nowSeconds()));
      ids.push(idOf(w));
    }
    return ids;
  });
  if (!Array.isArray(queued)) return queued;
  // The signer is asked with no lock held: it may take minutes (spec 03 §3).
  if (queued.length > 0) await queue.drain();
  return deps.locks.withLock(deps.writeLock, async (): Promise<ConfirmRemovalsResult> => {
    const at = await look();
    if (!at) return { ok: false, reason: 'not-writer' };
    const reqs: SaveRequest[] = [], fresh: VerifiedEvent[] = [];
    const lacks = new Set<'refused' | 'waiting'>();
    let missing: ConfirmRemovalsResult & { ok: false } | null = null;
    for (const { wanted: w, held, epochs } of at.plans) {
      let event = held?.event ?? null;
      if (!event) {
        const item = await queue.get(idOf(w));
        event = item?.signed ? verifySignedEvent(item.signed) : null;
        if (!event) { lacks.add(item?.state === 'rejected' ? 'refused' : 'waiting'); missing ??= { ok: false, reason: item?.state === 'rejected' ? 'signer-refused' : 'waiting-for-signer' }; continue; }
        if (!allowedSigners(at.snap.ledger.record, w.person).has(event.pubkey)) { await queue.forget(idOf(w)); missing ??= { ok: false, reason: 'not-allowed' }; continue; }
        fresh.push(event);
      }
      const tierName = widestTier(at.snap, w.person), copies = readableCopies(w.person, tierName, event, w.device, held?.cut ?? w.cut, epochs.filter((epoch) => !held?.under.has(epoch)));
      // A device nothing here binds has no such epoch: the removal is saved as any other fact.
      if (!held?.under.size && copies.length === 0) { const { epochId: _none, ...plain } = readableCopies(w.person, tierName, event, w.device, held?.cut ?? w.cut, ['-'])[0]!; copies.push(plain); }
      reqs.push(...copies);
    }
    // Before anything is saved: they count, and the other phones are told, also where nothing can be written in that vault.
    if (fresh.length > 0 && !(together && missing)) await deps.keep(fresh);
    if (missing) return lacks.size > 1 ? { ...missing, mixed: true } : missing;
    if (reqs.length > 0) {
      const saved = await deps.save(reqs);
      if (!saved.ok) return saved.reason === 'not-writer' ? { ok: false, reason: 'not-writer' } : { ok: false, reason: 'not-saved', detail: `${saved.reason}${'detail' in saved && saved.detail ? `:${saved.detail}` : ''}` };
    }
    // Also what an earlier call had signed and couldn't save.
    for (const w of wanted) await queue.forget(idOf(w));
    return { ok: true, saved: reqs.length };
  });
}
