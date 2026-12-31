import type { ProfileSession } from './runtime';

/** What one press of "Check and repair now" did (spec 05 §6). A relay or server that did not answer is not counted as checked; no answer proves what a server still holds. */
export interface RepairNowResult {
  /** Configured relays, and how many of them were compared with this device to the end. */
  relays: number; checked: number;
  /** Facts a relay lacked: taken by it now, and not (refused, unanswered, or waiting for a photo). */
  facts: number; factsLeft: number;
  /** Photos and recordings, counted once per server: missing from a server's answers so far, and taken by it now. */
  mediaMissing: number; mediaSent: number;
  /** Of those missing, the files a server said are too large for it: trying again later does not help. */
  mediaTooLarge: number;
  /** Sends a server refused for another reason, or that failed. */
  mediaFailed: number;
  /** The publish lane was sending photos already, so they were left to it. */
  mediaSending: boolean;
  /** It stopped before the end (the family record changed, the profile closed or the panel went), or the queue of what to send could not be completed. What was not
   * looked at is in none of the counts. */
  endedEarly: boolean;
}
/** Whether the panel says that not everything was checked or sent. */
export function repairUnfinished(result: RepairNowResult): boolean {
  return result.endedEarly || result.checked < result.relays || result.factsLeft > 0 || result.mediaFailed > 0 || !result.mediaSending && result.mediaSent + result.mediaTooLarge < result.mediaMissing;
}
type Session = Pick<ProfileSession, 'closed' | 'fathom' | 'repairFacts' | 'repairMedia'>;
interface Operation<T> { readonly result: Promise<T>; readonly settled: Promise<void>; cancel(): void }

/** One operation at a time, each to its physical end: the lanes take one, and a cancel must not leave work behind it. */
async function finished<T>(operation: Operation<T>, signal: AbortSignal): Promise<T> {
  const cancel = (): void => operation.cancel();
  if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
  try { const result = await operation.result; await operation.settled; return result; }
  finally { signal.removeEventListener('abort', cancel); }
}

/** Puts every fact and photo this device holds in the outbox, in batches; one already there keeps its answers. False when it could not go to the end. */
async function queueHeld(core: ReturnType<ProfileSession['fathom']>, record: string, signal: AbortSignal): Promise<boolean> {
  for (;;) {
    const step = await core.seedOutboxHistory({ expectedRecord: record, maxRows: 1024, signal });
    if (step.kind === 'refused') return false;
    if (!step.more) return true;
    // Rows were reported missing but none was added: asking again would never end.
    if (step.inserted.events + step.inserted.blobs === 0) return false;
  }
}

/**
 * Repair on demand (spec 05 §6): fact repair with every configured relay in turn, then each photo or recording this device holds to each media server that has not
 * taken it. One a server has taken is not sent again: nothing here can ask the server, and a whole library of photos is a lot to send on a guess. Null when there was
 * nothing to run against (closed, no family, not mode 2).
 */
export async function repairNow(session: Session, signal: AbortSignal): Promise<RepairNowResult | null> {
  const core = session.closed ? null : session.fathom(), record = core?.snapshot()?.ledger.record.eventId;
  if (!core || !record || signal.aborted) return null;
  const { configuration } = await core.outbox().read();
  if (configuration.mode !== 2 || configuration.relays.length === 0) return null;
  const done: RepairNowResult = { relays: configuration.relays.length, checked: 0, facts: 0, factsLeft: 0, mediaMissing: 0, mediaSent: 0, mediaTooLarge: 0, mediaFailed: 0, mediaSending: false, endedEarly: false };
  const live = (): boolean => !signal.aborted && !session.closed && core.snapshot()?.ledger.record.eventId === record;
  for (let relay = 0; relay < configuration.relays.length && live(); relay++) {
    const result = await finished(session.repairFacts({ discloseHeldFactIdsAndTimes: true, publishMissingFactCiphertext: true }, relay), signal);
    done.facts += result.progress.accepted; done.factsLeft += result.progress.selected - result.progress.accepted;
    if (result.kind === 'finished') done.checked++;
  }
  if (!live()) return { ...done, endedEarly: true };
  // What this device has come to hold since the profile opened (a photo fetched from another server) is not in the queue yet, so it is put there first.
  if (!await queueHeld(core, record, signal)) done.endedEarly = true;
  if (!live()) return { ...done, endedEarly: true };
  // Read again: the lane may have sent some meanwhile.
  const read = await core.outbox().read(), silent = new Set<string>();
  for (const { row, media } of read.rows) {
    if (row.type !== 'blob' || media?.kind !== 'uploadable' || !media.localBytes) continue;
    for (const target of read.configuration.media) {
      if (row.relays[target.id]?.state === 'ok') continue;
      done.mediaMissing++;
      // One that could not be reached, or that refuses this device's uploads, is not sent every photo in full.
      if (!live()) return { ...done, endedEarly: true };
      if (silent.has(target.id)) continue;
      const result = await finished(session.repairMedia({ expectedRecord: record, configurationRevision: read.configuration.revision, endpoint: target.id, sha256: row.ref, publishHeldMediaCiphertext: true }), signal);
      // The publish lane is sending these same photos, one at a time, and goes on with the rest.
      if (result.kind === 'blocked' && result.reason === 'attempt-in-flight' || result.kind === 'finished' && result.slotBusy) return { ...done, mediaSending: true };
      done.mediaSent += result.progress.accepted;
      // HTTP 413 is about that one file.
      if (result.kind === 'finished' && result.httpStatus === 413) done.mediaTooLarge++;
      else if (result.progress.errors > 0 || result.progress.refused > 0) { done.mediaFailed++; silent.add(target.id); }
    }
  }
  return done;
}
