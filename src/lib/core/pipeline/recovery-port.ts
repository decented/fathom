import { createSignQueue } from '../batches/sign-queue';
import { trustStored } from '../events/event';
import { KIND_FACT, readFactTags } from '../events/fact-event';
import { parseWire, wireJson } from '../events/wire';
import type { KeyRing } from '../keys/keyring';
import type { Clock, IdentitySigner, KV, Locks, Rng } from '../ports';
import { type EventRow, META, type Store } from '../store/store';
import { latestRelaySec } from './batching';
import type { Snapshot } from './rebuild';
import type { PendingSet, RecoveryPort } from './recover';
import { newestHeldEpoch } from './named-roots';
import { sealMany, type SaveManyResult, type SaveRequest, type SealedFact, type SessionInternals } from './save';
import { RESTORE_MARKER } from './recovery-meta';

/** Internal session composition; loaded with recovery only, after the facade's existing lifecycle checks. */
export interface RecoveryPortDeps {
  device: string; person: string; rng: Rng; clock: Clock; locks: Locks; writeLock: string;
  store: Store; queueKv: KV; queueOpen(): boolean;
  snapshot(): Snapshot | null; ring(): KeyRing | null; internals: SessionInternals;
  /** Whether this root of the vault is here to be written under (`Fathom.holdsRoot`). */
  holdsRoot(vaultId: string, rootFp: string): Promise<boolean>;
  save(reqs: readonly SaveRequest[], sealed?: readonly SealedFact[], meta?: Record<string, string | null>): Promise<SaveManyResult>;
}

export function createRecoveryPort(args: RecoveryPortDeps, signer: IdentitySigner): RecoveryPort {
  const { store, clock, locks, writeLock, queueKv, queueOpen, internals } = args;
  async function pendingRecovery(): Promise<PendingSet | null> {
    const raw = await store.meta(META.recovery);
    if (raw === null) return null;
    try {
      const p: unknown = JSON.parse(raw);
      if (typeof p !== 'object' || p === null || Array.isArray(p)) return null;
      const { key, cover, facts } = p as { key?: unknown; cover?: unknown; facts?: unknown };
      if (typeof key !== 'string' || typeof cover !== 'string' || !Array.isArray(facts) || facts.length === 0) return null;
      const out: SealedFact[] = [];
      for (const x of facts as { wire?: unknown; req?: unknown; l?: unknown }[]) {
        const event = typeof x.wire === 'string' ? trustStored(parseWire(x.wire)) : null;
        if (!event || event.pubkey !== args.device || typeof x.l !== 'string' || typeof x.req !== 'object' || x.req === null) return null;
        out.push({ event, req: x.req as SaveRequest, l: x.l });
      }
      return { key, cover, sealed: out };
    } catch {
      return null;
    }
  }

  const pendingText = (p: PendingSet): string => JSON.stringify({ key: p.key, cover: p.cover, facts: p.sealed.map((f) => ({ wire: wireJson(f.event), req: f.req, l: f.l })) });

  // Its items sit under this signer's pubkey (M1c final review L1), apart from the session queue's and any other signer's.
  const queue = createSignQueue({ kv: queueKv, signer, clock, locks, device: args.device, writable: queueOpen });
  const port: RecoveryPort = {
    device: args.device,
    person: args.person,
    rng: args.rng,
    nowSeconds: () => clock.nowSeconds(),
    snapshot: args.snapshot,
    queue,
    forget: async (ids) => {
      for (const id of ids) await queue.forget(id);
    },
    locked: (fn) => locks.withLock(writeLock, fn),
    factRows: async (author) => {
      const { events, parked } = await store.readAll();
      const out: EventRow[] = events.filter((r) => r.kind === KIND_FACT && r.author === author);
      // Parked facts are the device's too (say, waiting for a key): a batch range has no holes (spec 03 §3).
      for (const r of parked) {
        if (r.author !== author) continue;
        const ev = trustStored(parseWire(r.wire));
        const t = ev && ev.kind === KIND_FACT ? readFactTags(ev) : null;
        if (ev && t) out.push({ id: r.id, wire: r.wire, kind: ev.kind, author, v: t.tierId, c: t.counter, authored: false, storedAt: r.since });
      }
      return out;
    },
    allRows: async () => { const { events, parked } = await store.readAll(); return [...events, ...parked]; },
    epochHeld: (owner, tierName, epoch) => {
      const tier = internals.writeTier(owner, tierName); tier?.key.fill(0);
      // Also where the current epoch can't be written, as a save under a named one goes there too (save.ts `tierFor`).
      const tierId = tier?.tierId ?? args.snapshot()?.ledger.record.vaults.find((v) => v.pubkey === owner)?.tiers[tierName], key = tierId === undefined ? null : internals.epochKey?.(tierId, epoch) ?? null; key?.fill(0);
      return key !== null;
    },
    epochNow: (owner, tierName) => { const tier = internals.writeTier(owner, tierName); tier?.key.fill(0); return tier?.epochId ?? null; },
    olderEpoch: async (owner, tierName) => {
      const snap = args.snapshot();
      if (snap === null || port.epochNow(owner, tierName) !== null) return null;
      return newestHeldEpoch(snap, owner, tierName, args.holdsRoot, (epoch) => port.epochHeld(owner, tierName, epoch));
    },
    deletedRows: (author) => store.deletedRows(author),
    latestRelaySec: () => latestRelaySec(store),
    restoreIncomplete: async () => (await store.meta(RESTORE_MARKER)) !== null,
    ownRootHeld: () => {
      const snapshot = args.snapshot();
      const record = snapshot?.records[snapshot.records.length - 1];
      const vault = record?.vaults.find((v) => v.pubkey === args.person);
      return vault !== undefined && (args.ring()?.hasCurrentRoot(vault.vaultId) ?? false);
    },
    writeTierHeld: (vaultOwner, tierName) => {
      const t = args.ring()?.writeTier(vaultOwner, tierName, undefined, args.snapshot()?.ledger);
      t?.key.fill(0);
      return t !== null && t !== undefined;
    },
    pending: pendingRecovery,
    setPending: async (p) => {
      await store.commit({ meta: { [META.recovery]: p ? pendingText(p) : null } });
    },
    seal: (reqs) => sealMany(reqs, internals),
    save: (sealed, reqs) => args.save(reqs, sealed, { [META.recovery]: null }),
  };
  return port;
}
