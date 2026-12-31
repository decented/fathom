import { HEX64 } from '../core';
import { rootNumberFits } from '../core/keys/ring-metadata';
import { SIGNER_ERRORS } from '../core/keys/root-lock';
import { type ChildPorts, liveFathom, readRecordSlot, type RecordSlot, runGuarded, signAndSaveVersion } from './child-profile';
import { readSealedJson, rootHelloName, writeSealedJson } from './key-names';
import { nextRecord } from './records';
import type { PendingOutcome } from './runtime';
import type { SessionHost } from './runtime-ports';

/** A root hello the managing guardian's device is acting on, and the record version it asked the signer for (kept so a repeat is the same event, 01 §4). */
interface RootHelloProgress { v: 1; vaultId: string; rootFp: string; n: number; record: RecordSlot | null }

async function readProgress(host: Pick<SessionHost, 'keyStore'>, vaultId: string): Promise<RootHelloProgress | null> {
  let raw: Record<string, unknown> | null;
  try { raw = await readSealedJson(host.keyStore, rootHelloName(vaultId)); } catch { return null; }
  if (!raw || raw['v'] !== 1 || raw['vaultId'] !== vaultId || typeof raw['rootFp'] !== 'string' || !HEX64.test(raw['rootFp']) || !Number.isSafeInteger(raw['n'])) return null;
  try { return { v: 1, vaultId, rootFp: raw['rootFp'], n: raw['n'] as number, record: readRecordSlot(raw['record']) }; } catch { return null; }
}

/** What was begun for a hello that is refused for its number (`too-high`), as an earlier version of Fathom did: gone with it. What was begun for another hello stays. */
export async function dropRootHello(host: Pick<SessionHost, 'keyStore'>, hello: { vaultId: string; rootFp: string; n: number }): Promise<void> {
  const kept = await readProgress(host, hello.vaultId);
  if (kept?.rootFp === hello.rootFp && kept.n === hello.n) await host.keyStore.delete(rootHelloName(hello.vaultId));
}

/**
 * The managing guardian's handling of a root hello (spec 06 §5 (c), 04 §6), once the Core has judged it (`judgeRootHello`: from a device bound, and not removed, to
 * a root holder of the vault, with a higher `n`): this device signs the next record version listing the vault's new `root_fp` and `root_n` and saves it as the
 * `family` fact, as every record change does (`signAndSaveVersion`, with the accepted record as the expected one); the publish lane then fans it out. Idempotent:
 * once the record lists the root, or a newer root, it does nothing, nor with a number no root can have. `waiting` while the signer is asleep or the record moved on meanwhile.
 */
export async function listHelloRoot(host: SessionHost, ports: Pick<ChildPorts, 'clock' | 'checkpoint' | 'onError'>, signal: AbortSignal,
  hello: { vaultId: string; rootFp: string; n: number }): Promise<PendingOutcome & { signer?: true }> {
  const name = rootHelloName(hello.vaultId);
  // Spec 05 §6: the inbox ends its pass when the signer refused or did not answer the record version (and counts it against the hello), unlike a refusal of
  // anything else, which it retries later.
  let signer = false;
  const outcome = await runGuarded(async () => {
    const record = liveFathom(host, signal).snapshot()?.ledger.record;
    if (!record) return { status: 'waiting', cause: 'working' };
    const entry = record.vaults.find((v) => v.vaultId === hello.vaultId);
    if ((record.handoverTo ?? record.managing) !== host.profile.person || !entry || entry.rootFp === hello.rootFp || !rootNumberFits(hello.n, entry.rootN)) {
      const kept = await readProgress(host, hello.vaultId);
      if (kept && (kept.rootFp === hello.rootFp || entry && !rootNumberFits(kept.n, entry.rootN))) await host.keyStore.delete(name);
      return { status: 'done' };
    }
    let p = await readProgress(host, hello.vaultId);
    // Another hello for this vault was being listed: the newer one replaces it (a later re-root's root supersedes the earlier one, 04 §6).
    if (p && (p.rootFp !== hello.rootFp || p.n !== hello.n)) p = null;
    if (!p) {
      p = { v: 1, vaultId: hello.vaultId, rootFp: hello.rootFp, n: hello.n, record: null };
      await writeSealedJson(host.keyStore, name, { ...p });
    }
    const signed = await signAndSaveVersion(host, ports, signal, {
      get: () => p!.record,
      put: async (record) => { p = { ...p!, record }; await writeSealedJson(host.keyStore, name, { ...p }); },
    }, (prev, current) => nextRecord(prev, { vaults: current.vaults.map((e) => (e.vaultId === hello.vaultId && e.rootN < hello.n ? { ...e, rootFp: hello.rootFp, rootN: hello.n } : e)) }),
    'root-hello', record.eventId).catch((error: unknown) => {
      if (!signal.aborted && SIGNER_ERRORS.has((error as { name?: unknown } | null)?.name as string)) signer = true;
      throw error;
    });
    if (!liveFathom(host, signal).snapshot()?.records.some((r) => r.eventId === signed.id)) return { status: 'waiting', cause: 'working' };
    await host.keyStore.delete(name);
    return { status: 'done' };
  }, ports, signal);
  return signer && outcome.status !== 'done' ? { ...outcome, signer: true } : outcome;
}
