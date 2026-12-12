import { isPlainObject } from '../facts/content';
import type { DeviceKey } from '../events/fact-event';
import { captureEpochConfig } from './epoch-fanout-metadata';
import type { createDeviceSetupMetadata } from './device-setup-metadata';
import type { DeviceSetupStoredMetadata, DeviceSetupStoredJournal } from './device-setup-store';
import { captureDeviceSetupTargetPending, checkDeviceSetupTargetPendingIndex, type DeviceSetupTargetPending } from './device-setup-target-pending';
import { captureDeviceSetupTargetInstalling, checkDeviceSetupTargetInstallingIndex } from './device-setup-target-installing';
import { captureDeviceSetupTargetCompleted, checkDeviceSetupTargetCompletedIndex, checkDeviceSetupTargetCompletedFloors } from './device-setup-target-completed';

type Codec = Pick<ReturnType<typeof createDeviceSetupMetadata>, 'captureJournal' | 'captureIndex'>;
type Installing = ReturnType<typeof captureDeviceSetupTargetInstalling>;
type Completed = ReturnType<typeof captureDeviceSetupTargetCompleted>;
export type DeviceSetupRemovalPhase =
  | { readonly phase: 'pending'; readonly pending: DeviceSetupTargetPending }
  | { readonly phase: 'installing'; readonly pending: DeviceSetupTargetPending; readonly installing: Installing }
  | { readonly phase: 'completed'; readonly pending: DeviceSetupTargetPending; readonly completed: Completed };
export class DeviceSetupRemovalPhaseHeld extends Error {
  constructor() { super('Invalid device setup removal phase'); }
}
function invalid(): never { throw new DeviceSetupRemovalPhaseHeld(); }
function fields(raw: unknown, names: readonly string[], check: () => void): Record<string, unknown> {
  check(); const plain = isPlainObject(raw); check(); if (!plain) invalid();
  const symbols = Object.getOwnPropertySymbols(raw as object); check(); if (symbols.length) invalid();
  const result: Record<string, unknown> = Object.create(null); let visits = 0;
  for (const name in raw as Record<string, unknown>) {
    check(); if (++visits > names.length) invalid();
    const field = Object.getOwnPropertyDescriptor(raw, name); check(); if (!names.includes(name) || !field?.enumerable || !Object.hasOwn(field, 'value')) invalid(); result[name] = field.value;
  }
  check(); if (Object.keys(result).length !== names.length) invalid(); return result;
}

/** Integrity of one actual opened metadata phase, linked to the original branded protected
 * bootstrap. Caller owns the COMPLETE native image and sealed namespace under one shared
 * key/Store read+byte budget. This supplies no row/family/root/frontier authentication,
 * receipt, Store ownership, erasure or readiness grant. No signer, lease or live-source
 * check is made. Physical rows (including an unstaged pending hello) remain a separate audit. */
export function captureDeviceSetupRemovalPhase(args: {
  bootstrap: DeviceSetupTargetPending; stored: DeviceSetupStoredMetadata; codec: Codec;
  floors: Readonly<Record<string, string>>; device: DeviceKey; metaKey: Uint8Array; check(): void;
}): DeviceSetupRemovalPhase {
  let failed = false, failure: unknown;
  const latch = (error: unknown): unknown => { if (!failed) { failed = true; failure = error; } return failure; };
  const current = (): void => { if (failed) throw failure; try { args.check(); } catch (error) { throw latch(error); } };
  try {
    current(); const bootstrap = args.bootstrap; current(); const supplied = args.stored; current(); const codec = args.codec; current();
    const stored = fields(supplied, ['index', 'journals'], current), journals = stored.journals; current();
    if (!Array.isArray(journals)) invalid(); const prototype = Object.getPrototypeOf(journals); current(); if (prototype !== Array.prototype) invalid();
    const symbols = Object.getOwnPropertySymbols(journals); current(); if (symbols.length) invalid();
    const count = Object.getOwnPropertyDescriptor(journals, 'length'); current(); if (!count || !Object.hasOwn(count, 'value') || count.value !== 1) invalid();
    const entry = Object.getOwnPropertyDescriptor(journals, '0'); current(); if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) invalid();
    let visits = 0; for (const name in journals) { current(); if (++visits > 1 || name !== '0' || !Object.hasOwn(journals, name)) invalid(); }
    // This check also requires the exact private bootstrap brand. A copied lookalike
    // cannot become a removal-phase context by matching its public scalar fields.
    checkDeviceSetupTargetPendingIndex(stored.index as DeviceSetupStoredMetadata['index'], bootstrap, codec, current);
    const captured = fields(entry.value, ['journal', 'proofs'], current), journal = captureEpochConfig(captured.journal, current);
    if (!isPlainObject(journal) || !isPlainObject(journal.state)) invalid();
    const original: DeviceSetupStoredJournal = { journal: journal as unknown as DeviceSetupStoredJournal['journal'], proofs: captured.proofs as DeviceSetupStoredJournal['proofs'] };
    const expected = { profile: bootstrap.state.profile, reservation: bootstrap.state.reservation };
    const bind = (pending: DeviceSetupTargetPending): void => {
      current();
      if (pending.journal.person !== bootstrap.journal.person || pending.journal.device !== bootstrap.journal.device || pending.journal.ceremony !== bootstrap.journal.ceremony
        || pending.state.qr !== bootstrap.state.qr || pending.hello.innerWire !== bootstrap.hello.innerWire || pending.hello.wire !== bootstrap.hello.wire) invalid();
      current();
    };
    const noFloors = (): void => {
      current(); const floors = args.floors; current(); const plain = isPlainObject(floors); current(); if (!plain) invalid(); const symbols = Object.getOwnPropertySymbols(floors); current(); if (symbols.length) invalid();
      for (const _name in floors) { current(); invalid(); } current();
    };
    let result: DeviceSetupRemovalPhase;
    if (journal.state.phase === 'pending') {
      const pending = captureDeviceSetupTargetPending({ stored: original, expected, codec, check: current });
      checkDeviceSetupTargetPendingIndex(stored.index as DeviceSetupStoredMetadata['index'], pending, codec, current); bind(pending); noFloors();
      result = { phase: 'pending', pending };
    } else if (journal.state.phase === 'installing') {
      const installing = captureDeviceSetupTargetInstalling({ stored: original, expected, codec, check: current });
      checkDeviceSetupTargetInstallingIndex(stored.index as DeviceSetupStoredMetadata['index'], installing, codec, current); bind(installing.pending); noFloors();
      result = { phase: 'installing', pending: installing.pending, installing };
    } else if (journal.state.phase === 'completed') {
      const completed = captureDeviceSetupTargetCompleted({ stored: original, expected, codec, check: current });
      checkDeviceSetupTargetCompletedIndex(stored.index as DeviceSetupStoredMetadata['index'], completed, codec, current); bind(completed.installing.pending);
      current(); checkDeviceSetupTargetCompletedFloors({ completed, floors: args.floors, device: args.device, metaKey: args.metaKey, check: current }); current();
      result = { phase: 'completed', pending: completed.installing.pending, completed };
    } else invalid();
    current(); return Object.freeze(result);
  } catch (error) { throw latch(error); }
}
