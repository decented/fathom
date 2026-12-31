import { HEX32, HEX64 } from '../core';
import { type DeviceDb, familyMakingKey } from './device-db';

// Family flows under way (spec 15 §3 "Family flows under way", 05 §4): while an add-a-child or a child-profile flow runs, a plain device setting
// `family-making:<guardian profile id>` records each flow's kind, step and ids, never names. The flows' own progress is sealed in the guardian's KeyStore, which a
// re-key of a forgotten lock cannot open; this is what the re-key reads (from the OLD row) to resume the flow or cleanly undo it (rekey.ts `stepFamilyFlows`).
//
// A removal of a child profile is noted too (kind `remove-child`, the profile being removed): its sealed progress outlives the profile's row, so the screens find it again by this.
// Written BEFORE the sealed progress each time it moves and cleared AFTER the sealed progress is deleted, so the setting is never behind the progress: a crash between
// the two leaves a flow the re-key finds nothing to resume (it checks what exists, as every resumable flow does, 01 §4), never a flow it cannot see.
// JSON: `{ "v": 1, "flows": [{ "kind", "step", "vault", "child", "profile", "device", "alone", "again"? }] }`; ids are lowercase hex (32 for a vault or profile id, 64 for a key).

export type FlowKind = 'add-child' | 'child-profile' | 'remove-child';

export interface MakingFlow {
  kind: FlowKind;
  /** The flow's state on disk (`AddChildState` or `ChildProfileState`): the effect before it is done. Advisory: a re-key decides by what exists. */
  step: string;
  /** An add-a-child's vault id, chosen before anything is made. */
  vault: string | null;
  /** The child's identity key, once known. */
  child: string | null;
  /** The child profile's id (the id of its KeyStore namespace and registry row); a removal's is the profile being removed. */
  profile: string | null;
  /** The child profile's device public key, once its key is made. */
  device: string | null;
  /** A child-profile flow begun on its own ("Add a child to this device"), not as the end of an add-a-child (which runs it itself). */
  alone: boolean;
  /** A removal that is followed by a new profile for the same child ("Set up again"): the new profile's id. The old one can be gone already, and then this is all a re-key sees of it. */
  again?: string;
}

export interface FlowId {
  kind: FlowKind;
  /** A child-profile flow's profile id. */
  profile?: string | null;
}

const same = (a: FlowId, b: FlowId): boolean => a.kind === b.kind && (a.kind === 'add-child' || (a.profile ?? null) === (b.profile ?? null));

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const hexOrNull = (x: unknown, re: RegExp): x is string | null => x === null || (typeof x === 'string' && re.test(x));

/**
 * The flows under way for a guardian profile: `[]` for none. `null` when the setting is there and is not what this wrote (never read as "nothing under way": a re-key shows the
 * warning and the person's go-ahead before it sets the value aside, spec 15 §3 "Family flows under way"). Nothing earlier than this format has shipped, so no older value is read.
 */
export async function readFamilyMaking(db: DeviceDb, guardianProfileId: string): Promise<MakingFlow[] | null> {
  const raw = await db.setting(familyMakingKey(guardianProfileId));
  if (raw === null) return [];
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(o) || o['v'] !== 1 || !Array.isArray(o['flows'])) return null;
  const out: MakingFlow[] = [];
  for (const f of o['flows'] as unknown[]) {
    if (!isObject(f) || (f['kind'] !== 'add-child' && f['kind'] !== 'child-profile' && f['kind'] !== 'remove-child') || typeof f['step'] !== 'string' || f['step'].length === 0 || f['step'].length > 32) return null;
    if (!hexOrNull(f['vault'], HEX32) || !hexOrNull(f['child'], HEX64) || !hexOrNull(f['profile'], HEX32) || !hexOrNull(f['device'], HEX64) || typeof f['alone'] !== 'boolean') return null;
    if (!(f['again'] === undefined || (typeof f['again'] === 'string' && HEX32.test(f['again'])))) return null;
    out.push({ kind: f['kind'], step: f['step'], vault: f['vault'], child: f['child'], profile: f['profile'], device: f['device'], alone: f['alone'], ...(typeof f['again'] === 'string' ? { again: f['again'] } : {}) });
  }
  return out;
}

/**
 * The child devices whose set-up is under way (an add-a-child or a child profile that has the device's key): a recovery never removes them and the leftovers list never shows them
 * (spec 15 §3 "A child device whose set-up is still under way is kept"). A removal's device is not one: it has a row or its removal is already saved.
 */
export const settingUpDevices = (flows: readonly MakingFlow[] | null): string[] =>
  (flows ?? []).filter((f) => f.kind !== 'remove-child' && f.device !== null).map((f) => f.device!);

/** The devices a recovery must not remove nor list as leftovers for this guardian profile: those of every profile on the device and those being set up. */
export async function heldDevices(db: DeviceDb, guardianProfileId: string): Promise<Set<string>> {
  const out = new Set((await db.profiles()).map((p) => p.device));
  for (const d of settingUpDevices(await readFamilyMaking(db, guardianProfileId))) out.add(d);
  return out;
}

/** The flows to a setting value; none deletes it. */
export const encodeFamilyMaking = (flows: readonly MakingFlow[]): string | null => (flows.length === 0 ? null : JSON.stringify({ v: 1, flows }));

// Read-modify-write of one setting from flows that interleave at their awaits (an add-a-child runs its child profile while another is made): one chain per database.
const chains = new WeakMap<object, Promise<unknown>>();
function serial<T>(db: object, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(db) ?? Promise.resolve()).then(fn, fn);
  chains.set(db, next.catch(() => undefined));
  return next;
}

/**
 * Records (or moves) a flow. `alone` left out keeps what the setting says (a child-profile flow that an add-a-child runs stays that), else is `true`. A setting that cannot be
 * read is replaced by this flow alone: the flow's own sealed progress is the truth for a run that can open it.
 */
export function noteFlow(db: DeviceDb, guardianProfileId: string, given: Omit<MakingFlow, 'alone'> & { alone?: boolean }): Promise<void> {
  return serial(db, async () => {
    const flows = (await readFamilyMaking(db, guardianProfileId)) ?? [];
    const flow: MakingFlow = { ...given, alone: given.alone ?? flows.find((f) => same(f, given))?.alone ?? true };
    const next = flows.some((f) => same(f, flow)) ? flows.map((f) => (same(f, flow) ? flow : f)) : [...flows, flow];
    await db.putSetting(familyMakingKey(guardianProfileId), encodeFamilyMaking(next));
  });
}

/** Forgets a flow (it finished, was declined or was given up). Harmless when it is not there. */
export function clearFlow(db: DeviceDb, guardianProfileId: string, which: FlowId): Promise<void> {
  return serial(db, async () => {
    const flows = await readFamilyMaking(db, guardianProfileId);
    if (flows === null) return void (await db.putSetting(familyMakingKey(guardianProfileId), null));
    const next = flows.filter((f) => !same(f, which));
    if (next.length !== flows.length) await db.putSetting(familyMakingKey(guardianProfileId), encodeFamilyMaking(next));
  });
}

/** Replaces the whole setting (a re-key rebuilds it for the new profile id). */
export function writeFamilyMaking(db: DeviceDb, guardianProfileId: string, flows: readonly MakingFlow[]): Promise<void> {
  return serial(db, () => db.putSetting(familyMakingKey(guardianProfileId), encodeFamilyMaking(flows)));
}
