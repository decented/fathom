import { fromHex, HEX64, toHex } from '../bytes';
import type { VerifiedEvent } from '../events/event';
import type { DeviceKey } from '../events/fact-event';
import { wireJson } from '../events/wire';
import { deviceItemId } from '../facts/fields';
import type { KeyRing } from '../keys/keyring';
import { OpeningScope } from '../opening';
import type { Snapshot } from '../pipeline/rebuild';
import type { SaveManyResult, SaveRequest } from '../pipeline/save';
import type { Clock, Rng } from '../ports';
import type { DeletedRow } from '../store/store';
import type { Rows } from '../store/write';
import { buildChildSetupPacket, ChildDeviceSetupError, childSetupSource, type ChildDeviceSetupRefusal } from './child-device-setup';
import { deviceCheckWords } from './device-check-words';
import { captureDeviceSetupChain } from './device-setup-chain';
import { openDeviceSetupMessage } from './device-setup-message';
import { DEVICE_SETUP_CODE_SECONDS, encodeDeviceSetupQr } from './device-setup-qr';
import type { EpochHandoverCarried } from './epoch-handover';
import { liveEpochBinding } from './epoch-trial';
import { eventProof } from './outbox-session';

// The guardian's side of a child's device set-up (spec 01 §7, 02 §3; M4 task 10), behind the session's five `…ChildDeviceSetup` methods. The ceremony lives in
// this session's memory only (decided here): closing the screen, the profile or the page ends it, and the child's device starts again with a new code. The
// code is 16 random bytes, valid 10 minutes, and spent by the first hello (02 §3): a second distinct hello for it holds the ceremony.

export type ChildSetupPhase = 'issued' | 'candidate' | 'bound' | 'held';
export type ChildSetupHeld = 'competing-hello' | 'known-device' | 'expired';
export interface ChildSetupCeremony {
  readonly id: string; readonly child: string; readonly code: string; readonly qr: string; readonly expiresAt: number; readonly relays: readonly string[];
  /** The latest reading of this device's clock the ceremony has seen: a lower one is a clock moved back, and ends the code (valid 10 minutes, 02 §3). */
  seen: number;
  phase: ChildSetupPhase; candidate: { device: string; inner: string; words: readonly string[] } | null; binding: string | null; held: ChildSetupHeld | null;
}
export type IssueChildDeviceSetupResult =
  | { ok: true; ceremony: string; qr: string; expiresAt: number }
  | { ok: false; reason: ChildDeviceSetupRefusal | 'not-writer' | 'no-family' | 'busy' };
export type AcceptChildDeviceSetupHelloResult =
  | { kind: 'candidate'; device: string; words: readonly string[] } | { kind: 'ignored' } | { kind: 'held'; reason: ChildSetupHeld | 'closed' };
export type ConfirmChildDeviceSetupResult =
  | { kind: 'bound'; fact: string; device: string } | { kind: 'refused'; reason: ChildDeviceSetupRefusal | 'not-writer' | 'no-family' | 'closed' | 'expired' | 'state-not-ready' };
export type ChildDeviceSetupPacketResult =
  | { kind: 'packet'; device: string; wires: readonly string[]; index: readonly string[]; relays: readonly string[] }
  | { kind: 'refused'; reason: ChildDeviceSetupRefusal | 'not-writer' | 'no-family' | 'closed' | 'state-not-ready' };

export interface ChildSetupDeps {
  ceremonies: Map<string, ChildSetupCeremony>;
  person: string; device: DeviceKey; clock: Clock; rng: Rng;
  open(): boolean;
  snapshot(): Snapshot | null;
  ring(): KeyRing | null;
  configs(): ReadonlyMap<string, unknown>;
  /** The raw events of the accepted record chain and the trust anchor, or null when not at hand. */
  chain(): { events: readonly VerifiedEvent[]; anchor: string; familyId: string } | null;
  rows(): Promise<Rows>;
  barriers(): Promise<DeletedRow[]>;
  /** The ordinary save, for a caller that already holds the writer lock (`locked`). */
  saveHeld(reqs: readonly SaveRequest[]): Promise<SaveManyResult>;
  /**
   * For a caller that holds the writer lock (`locked`): commits this device's hand-over records (sync/epoch-handover.ts; 04 §6, ruling F7) for what a packet
   * built from `built` carried to `recipient`. Immediately before the commit it checks that the session is open and the writer (else `closed`) and that its
   * snapshot is still `built` (else `moved`); a seal or store failure is `failed`. Right after the commit it raises the staging generation. Never throws.
   */
  handOver(built: Snapshot, recipient: string, carried: readonly EpochHandoverCarried[]): Promise<'committed' | 'closed' | 'moved' | 'failed'>;
  locked<T>(fn: () => Promise<T>): Promise<T>;
}

const MAX_OPEN = 4;
const refusal = (error: unknown): ChildDeviceSetupRefusal => { if (error instanceof ChildDeviceSetupError) return error.reason; throw error; };
const draw = (rng: Rng): string => { const bytes = rng.bytes(16); try { return toHex(bytes); } finally { bytes.fill(0); } };
/** Whether the code has run out: past its 10 minutes, or the clock reads earlier than the ceremony has seen it (moved back; review R2-06). */
function expired(ceremony: ChildSetupCeremony, now: number): boolean {
  if (now < ceremony.seen || now >= ceremony.expiresAt) return true;
  ceremony.seen = now;
  return false;
}
/** A key the family already knows, as for an adult's device (02 §3; `device-setup-source-hello.ts`): this device, a member, a binding or conflict, a `device` fact
 * seen for the child, or a key the record's directory lists (review R2-05: one this guardian cannot read the binding of). */
function knownDevice(snapshot: Snapshot, own: string, child: string, device: string): boolean {
  const record = snapshot.ledger.record;
  if (device === own || device === record.managing || snapshot.ledger.devices.has(device) || snapshot.ledger.conflicts.has(device) || snapshot.ledger.deviceFactSeen(device, child)) return true;
  if ([...record.guardians, ...record.children].some((member) => member.pubkey === device)) return true;
  return Object.values(record.devices).some((listed) => listed.includes(device));
}

/** A child set-up code (QR) for `child` on this guardian's device. */
export function issueChildDeviceSetup(deps: ChildSetupDeps, child: string): Promise<IssueChildDeviceSetupResult> {
  if (!deps.open()) return Promise.resolve({ ok: false, reason: 'not-writer' });
  return deps.locked(async (): Promise<IssueChildDeviceSetupResult> => {
    if (!deps.open()) return { ok: false, reason: 'not-writer' };
    const snapshot = deps.snapshot(), ring = deps.ring(), raw = deps.chain();
    if (!snapshot || !ring || !raw || typeof child !== 'string' || !HEX64.test(child)) return { ok: false, reason: 'no-family' };
    let source;
    try { source = childSetupSource(snapshot, deps.person, deps.device.pubkey, child); } catch (error) { return { ok: false, reason: refusal(error) }; }
    // A root holder of the child's vault (04 §4): only such a device writes the child's `device` fact and holds every epoch of the child's tiers.
    if (!ring.hasCurrentRoot(source.vault.vaultId)) return { ok: false, reason: 'no-root' };
    const now = deps.clock.nowSeconds();
    for (const [id, value] of deps.ceremonies) if (value.phase !== 'bound' && value.expiresAt <= now) deps.ceremonies.delete(id);
    if ([...deps.ceremonies.values()].filter((value) => value.phase === 'issued' || value.phase === 'candidate').length >= MAX_OPEN) return { ok: false, reason: 'busy' };
    let chain;
    try { chain = captureDeviceSetupChain(raw.events.map(wireJson), raw.anchor, raw.familyId, () => {}); } catch { return { ok: false, reason: 'no-family' }; }
    if (chain.pin.head !== snapshot.ledger.record.eventId) return { ok: false, reason: 'no-family' };
    const storage = snapshot.ledger.record.storage, relays = storage.mode === 2 ? storage.relays : [];
    const id = draw(deps.rng), code = draw(deps.rng), expiresAt = now + DEVICE_SETUP_CODE_SECONDS;
    const qr = encodeDeviceSetupQr({ v: 1, type: 'fathom-child-device-setup', ...chain.pin, person: child, device: deps.device.pubkey, code,
      issuedAt: now, expiresAt, relays }, () => {});
    deps.ceremonies.set(id, { id, child, code, qr, expiresAt, relays: Object.freeze([...relays]), seen: now,
      phase: 'issued', candidate: null, binding: null, held: null });
    return { ok: true, ceremony: id, qr, expiresAt };
  });
}

/** A wrap read from this device's relays during the ceremony (02 §3): a hello carrying the code shows the check words; a second distinct one holds the ceremony;
 * anything else is ignored. */
export function acceptChildDeviceSetupHello(deps: ChildSetupDeps, id: string, wire: string): Promise<AcceptChildDeviceSetupHelloResult> {
  return deps.locked(async (): Promise<AcceptChildDeviceSetupHelloResult> => {
    const ceremony = deps.ceremonies.get(id);
    if (!ceremony || !deps.open()) return { kind: 'held', reason: 'closed' };
    if (ceremony.phase === 'held') return { kind: 'held', reason: ceremony.held! };
    if (ceremony.phase === 'bound') return { kind: 'ignored' }; // a later hello cannot undo the binding or authorize another (02 §3)
    if (expired(ceremony, deps.clock.nowSeconds())) { ceremony.phase = 'held'; ceremony.held = 'expired'; return { kind: 'held', reason: 'expired' }; }
    const scope = new OpeningScope();
    let hello;
    try {
      const opened = openDeviceSetupMessage(wire, deps.device, scope, () => {});
      if (opened.kind !== 'hello' || opened.code !== ceremony.code) return { kind: 'ignored' };
      hello = { device: opened.device, inner: opened.inner.id };
    } catch { return { kind: 'ignored' }; }
    finally { scope.cancel(); }
    if (ceremony.candidate) {
      if (ceremony.candidate.inner === hello.inner) return { kind: 'candidate', device: ceremony.candidate.device, words: ceremony.candidate.words };
      ceremony.phase = 'held'; ceremony.held = 'competing-hello'; ceremony.candidate = null;
      return { kind: 'held', reason: 'competing-hello' };
    }
    const snapshot = deps.snapshot();
    if (!snapshot || knownDevice(snapshot, deps.device.pubkey, ceremony.child, hello.device)) {
      ceremony.phase = 'held'; ceremony.held = 'known-device';
      return { kind: 'held', reason: 'known-device' };
    }
    const code = fromHex(ceremony.code, 16);
    try {
      const words = Object.freeze([...deviceCheckWords(code, hello.device)]);
      ceremony.candidate = { ...hello, words }; ceremony.phase = 'candidate';
      return { kind: 'candidate', device: hello.device, words };
    } finally { code.fill(0); }
  });
}

/** The guardian confirmed the words: this device writes the child's `device` fact in the child's `own` tier (06 §4, 01 §7 step 5). */
export function confirmChildDeviceSetup(deps: ChildSetupDeps, id: string): Promise<ConfirmChildDeviceSetupResult> {
  // Under the writer lock from the phase check through the save: a hello judged meanwhile (which also takes the lock) can no longer hold the ceremony
  // between the check and a written binding.
  return deps.locked(async (): Promise<ConfirmChildDeviceSetupResult> => {
    const ceremony = deps.ceremonies.get(id);
    if (!ceremony || !deps.open()) return { kind: 'refused', reason: 'closed' };
    if (ceremony.phase === 'bound' && ceremony.binding && ceremony.candidate) return { kind: 'bound', fact: ceremony.binding, device: ceremony.candidate.device };
    if (ceremony.phase !== 'candidate' || !ceremony.candidate) return { kind: 'refused', reason: 'state-not-ready' };
    if (expired(ceremony, deps.clock.nowSeconds())) { ceremony.phase = 'held'; ceremony.held = 'expired'; return { kind: 'refused', reason: 'expired' }; }
    const snapshot = deps.snapshot(), ring = deps.ring();
    if (!snapshot || !ring) return { kind: 'refused', reason: 'no-family' };
    let source;
    try { source = childSetupSource(snapshot, deps.person, deps.device.pubkey, ceremony.child); } catch (error) { return { kind: 'refused', reason: refusal(error) }; }
    if (!ring.hasCurrentRoot(source.vault.vaultId)) return { kind: 'refused', reason: 'no-root' };
    const target = ceremony.candidate.device;
    if (knownDevice(snapshot, deps.device.pubkey, ceremony.child, target)) return { kind: 'refused', reason: 'state-not-ready' };
    const saved = await deps.saveHeld([{ vaultOwner: ceremony.child, tierName: 'own',
      content: { type: 'device', item: deviceItemId(target), op: 'create', set: { device: target, label: 'New device', platform: 'web' } } }]);
    if (!saved.ok) return { kind: 'refused', reason: saved.reason === 'not-writer' ? 'not-writer' : 'state-not-ready' };
    const fact = saved.events[0]!.id, after = deps.snapshot();
    if (!after || liveEpochBinding(after.ledger, target, ceremony.child)?.bindingFactId !== fact) return { kind: 'refused', reason: 'recipient-not-bound' };
    ceremony.phase = 'bound'; ceremony.binding = fact;
    return { kind: 'bound', fact, device: target };
  });
}

/** The setup data for the bound child device (02 §3, 01 §7 step 5): facts, record envelopes and epoch keys, and the index. Built afresh on every call
 * ("send again" sends the same facts and new wraps; the new device takes the newest complete index). What it hands over counts as delivered (04 §6, ruling
 * F7): the hand-over records of the epochs it carries are committed in this same writer-lock turn, after the build and immediately before the return, and a
 * packet whose records cannot be committed is never returned. */
export function childDeviceSetupPacket(deps: ChildSetupDeps, id: string): Promise<ChildDeviceSetupPacketResult> {
  return deps.locked(async (): Promise<ChildDeviceSetupPacketResult> => {
    const ceremony = deps.ceremonies.get(id);
    if (!ceremony || !deps.open()) return { kind: 'refused', reason: 'closed' };
    if (ceremony.phase !== 'bound' || !ceremony.binding || !ceremony.candidate) return { kind: 'refused', reason: 'state-not-ready' };
    const snapshot = deps.snapshot(), ring = deps.ring(), raw = deps.chain();
    if (!snapshot || !ring || !raw) return { kind: 'refused', reason: 'no-family' };
    let source;
    try { source = childSetupSource(snapshot, deps.person, deps.device.pubkey, ceremony.child); } catch (error) { return { kind: 'refused', reason: refusal(error) }; }
    if (!ring.hasCurrentRoot(source.vault.vaultId)) return { kind: 'refused', reason: 'no-root' };
    const rows = await deps.rows(), barred = new Set((await deps.barriers()).filter((row) => row.type === 'event').map((row) => row.id));
    // The facts the install needs, published as themselves: only those this device may re-publish under Repair (05 §6, `eventProof`).
    const facts: string[] = [];
    for (const row of rows.events) {
      if (row.kind !== 4460) continue;
      const fact = snapshot.ledger.facts.get(row.id);
      if (!fact || (fact.content.type !== 'device' && fact.content.type !== 'batch')) continue;
      if (!(fact.vaultOwner === ceremony.child && fact.tierId === source.own) && !(fact.vaultOwner === deps.person && fact.tierId === source.family)) continue;
      if (eventProof(row, snapshot, barred).kind !== 'fact') continue;
      facts.push(row.wire);
    }
    if (!facts.some((wire) => (JSON.parse(wire) as { id: string }).id === ceremony.binding)) return { kind: 'refused', reason: 'state-not-ready' };
    facts.sort();
    const scope = new OpeningScope(), target = ceremony.candidate.device;
    try {
      let built;
      try {
        built = buildChildSetupPacket({ snapshot, source, configs: deps.configs(), keyFor: ring.keyFor, device: deps.device, target,
          binding: ceremony.binding, chain: raw.events, facts, rng: deps.rng, clock: deps.clock, scope, check: () => { if (!deps.open()) throw new ChildDeviceSetupError('invalid-packet'); } });
      } catch (error) { return { kind: 'refused', reason: refusal(error) }; }
      // Record before release (ruling F7, H2): the build refused a device a removal names, a signer-only one or one with no live binding, against `snapshot`;
      // the commit happens only while the session is still the writer on that very snapshot. Every failure is a refusal with an existing reason, never a
      // throw: the screen's `send` does not catch one (ui/setup/child-device-setup-source.svelte.ts).
      let recorded: Awaited<ReturnType<ChildSetupDeps['handOver']>>;
      try { recorded = await deps.handOver(snapshot, target, built.carried); } catch { recorded = 'failed'; }
      if (recorded === 'closed') return { kind: 'refused', reason: 'closed' };
      if (recorded !== 'committed') return { kind: 'refused', reason: 'state-not-ready' };
      return { kind: 'packet', device: target, wires: built.wires, index: built.index, relays: ceremony.relays };
    } finally { scope.cancel(); }
  });
}
