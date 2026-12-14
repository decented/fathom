import type { Authorise, Decision, EffectiveOp, FoldInput, ItemState } from './fold';
import type { FactType } from './types';
import { deviceItemId } from './fields';

export type TierName = 'own' | 'keepers' | 'private' | 'family' | 'audience';

export interface FamilyView {
  managing: string;
  guardians: ReadonlySet<string>;
  children: ReadonlySet<string>;
}

export interface AuthorityContext {
  family: FamilyView;
  /** Identity pubkey of the person whose vault holds the item. */
  vaultOwner: string;
  tierName: TierName;
  /** Person (identity pubkey) a device key is bound to, or null if unknown. Resolved by the binding layer (M1b). */
  personOfDevice(devicePubkey: string): string | null;
}

interface Who {
  person: string;
  child: boolean;
  guardian: boolean;
  guardians: ReadonlySet<string>;
  isOwner: boolean;
  managing: boolean;
  vaultGuardian: boolean;
  personOf(device: string): string | null;
}

type Check = (w: Who, s: ItemState | null) => boolean;
interface Rule {
  tiers: (child: boolean) => readonly TierName[];
  create?: Check;
  edit?: Check;
  tombstone?: Check;
  /**
   * The part of `tombstone` that holds whatever the item's creators are (spec 05 §7 condition 2). Only needed where
   * `tombstone` reads the creator set; otherwise `tombstone` itself is used.
   */
  tombstoneFree?: Check;
  tick?: Check;
}

const ownerOnly: Check = (w) => w.isOwner;
const guardianOnly: Check = (w) => w.guardian;
// Calendar facts live only in a family guardian's audience tier, and every author must be guardian-bound (09 §6).
const calendarGuardian: Check = (w) => w.guardian && w.vaultGuardian;
const ownerOrGuardianIfChild: Check = (w) => w.isOwner || (w.child && w.guardian);
const adultOwnerChildGuardian: Check = (w) => (w.child ? w.guardian : w.isOwner);
const asEntry = (child: boolean): readonly TierName[] => (child ? ['own'] : ['private', 'family']);
const widest = (child: boolean): readonly TierName[] => (child ? ['own'] : ['family']);
// A person's own things that are never shared with the family: a child's `own` tier (the guardians read it), an adult's `private` tier.
const personal = (child: boolean): readonly TierName[] => (child ? ['own'] : ['private']);
/**
 * Child's vault: a guardian always; the child only while no accepted create came from a guardian.
 * Adult's vault: the owner (spec 06 §4).
 */
const todoEditor: Check = (w, s) => {
  if (!w.child) return w.isOwner;
  if (w.guardian) return true;
  if (!w.isOwner || s === null) return false;
  return !s.createDevices.some((d) => {
    const p = w.personOf(d);
    return p !== null && w.guardians.has(p);
  });
};

const RULES: Record<FactType, Rule> = {
  entry: { tiers: asEntry, create: ownerOnly, edit: ownerOnly, tombstone: adultOwnerChildGuardian },
  'entry.concern': { tiers: (c) => (c ? ['keepers'] : []), create: guardianOnly, tombstone: guardianOnly },
  project: { tiers: asEntry, create: ownerOrGuardianIfChild, edit: ownerOrGuardianIfChild, tombstone: adultOwnerChildGuardian },
  todo: { tiers: asEntry, create: ownerOrGuardianIfChild, edit: todoEditor, tombstone: todoEditor, tombstoneFree: adultOwnerChildGuardian, tick: ownerOnly },
  // Habits (spec 08 §7): a habit follows the to-do rules, so a guardian can set one for a child and the child cannot then change it. A check is the
  // person saying "I did it that day": only their own devices write one, and only they take it back (a tombstone; there is nothing to edit).
  habit: { tiers: personal, create: ownerOrGuardianIfChild, edit: todoEditor, tombstone: todoEditor, tombstoneFree: adultOwnerChildGuardian },
  'habit.check': { tiers: personal, create: ownerOnly, tombstone: ownerOnly },
  // One thing in a person's plan for a day (spec 08 §8): only they plan their day. A guardian reads a child's.
  'plan.block': { tiers: personal, create: ownerOnly, edit: ownerOnly, tombstone: ownerOnly },
  'cal.event': {
    tiers: (c) => (c ? [] : ['audience']),
    create: (w) => calendarGuardian(w, null) && w.isOwner,
    edit: calendarGuardian,
    tombstone: calendarGuardian,
  },
  'cal.override': { tiers: (c) => (c ? [] : ['audience']), create: calendarGuardian, edit: calendarGuardian, tombstone: calendarGuardian },
  // Named calendars (spec 09 §14): sealed under their own audience tier, never in a child's vault. A guardian-bound device of the vault owner creates; any family guardian
  // edits. A tombstone is refused while `shared` is set (stop sharing first); the creator-free form ignores the state, so no later create can overturn a deletion. That
  // no live event names the calendar is not a fact about this item alone, so it is judged where a deletion is written (ui/calendar/named.ts), never in the fold.
  'cal.calendar': {
    tiers: (c) => (c ? [] : ['audience']),
    create: (w) => calendarGuardian(w, null) && w.isOwner,
    edit: calendarGuardian,
    tombstone: (w, s) => calendarGuardian(w, s) && s?.fields.shared !== true,
    tombstoneFree: calendarGuardian,
  },
  // Private shared calendars (spec 09 B.1): the share's key material, in the owner's private tier, never in a child's vault. Owner devices only.
  'cal.share': { tiers: (c) => (c ? [] : ['private']), create: ownerOnly, edit: ownerOnly, tombstone: ownerOnly },
  settings: { tiers: (c) => (c ? ['own'] : ['private']), create: ownerOnly, edit: ownerOnly },
  'child.policy': { tiers: (c) => (c ? ['own'] : []), create: guardianOnly, edit: guardianOnly },
  'adult.nudge': { tiers: (c) => (c ? [] : ['private']), create: ownerOnly, edit: ownerOnly },
  // 02 §1 (M5 task 10a): the public half of a device's signing session key. The adult's private tier, so a child's device never reads it, and refused in a child's vault, which has no such tier. Only the device itself: see `authorityFor`.
  'device.session': { tiers: (c) => (c ? [] : ['private']), create: ownerOnly, edit: ownerOnly },
  connection: {
    tiers: (c) => (c ? ['own'] : ['private']),
    create: adultOwnerChildGuardian,
    edit: adultOwnerChildGuardian,
    tombstone: adultOwnerChildGuardian,
  },
  device: { tiers: widest, create: adultOwnerChildGuardian, edit: adultOwnerChildGuardian },
  // spec 06 §4 batch row: a closing batch for a child's device is carried by a guardian's device (the ledger checks the 4465 link and the signer).
  batch: { tiers: widest, create: ownerOrGuardianIfChild },
  timestamp: { tiers: widest, create: ownerOrGuardianIfChild, edit: ownerOrGuardianIfChild },
  // A purge is judged by the target item's tombstone rule (authorisePurge); the generic path refuses it.
  purge: { tiers: () => ['own', 'keepers', 'private', 'family', 'audience'], create: () => false },
  family: { tiers: (c) => (c ? [] : ['family']), create: (w) => w.managing && w.isOwner, edit: (w) => w.managing && w.isOwner },
  'vault.config': { tiers: (c) => (c ? ['keepers'] : ['private']), create: adultOwnerChildGuardian, edit: adultOwnerChildGuardian },
  portfolio: {
    tiers: (c) => (c ? ['own'] : ['private']),
    create: ownerOrGuardianIfChild,
    edit: ownerOrGuardianIfChild,
    tombstone: ownerOrGuardianIfChild,
  },
};

export const RULED_TYPES = Object.keys(RULES) as FactType[];

function refuse(reason: string): Decision {
  return { ok: false, reason };
}

function checkFor(rule: Rule, op: EffectiveOp): Check | undefined {
  switch (op) {
    case 'create':
      return rule.create;
    case 'replace':
    case 'edit':
      return rule.edit;
    case 'tombstone':
      return rule.tombstone;
    case 'tick':
    case 'untick':
      return rule.tick;
    default: {
      const unreachable: never = op;
      return unreachable;
    }
  }
}

function whoOf(ctx: AuthorityContext, person: string, child: boolean): Who {
  return {
    person,
    child,
    guardian: ctx.family.guardians.has(person),
    guardians: ctx.family.guardians,
    isOwner: person === ctx.vaultOwner,
    managing: person === ctx.family.managing,
    vaultGuardian: ctx.family.guardians.has(ctx.vaultOwner),
    personOf: ctx.personOfDevice,
  };
}

function decide(ctx: AuthorityContext, author: string, type: string, op: EffectiveOp, s: ItemState | null): Decision {
  const person = ctx.personOfDevice(author);
  if (person === null) return refuse('unknown-device');
  if (!Object.prototype.hasOwnProperty.call(RULES, type)) return refuse('unknown-type');
  const rule = RULES[type as FactType];
  const child = ctx.family.children.has(ctx.vaultOwner);
  if (!rule.tiers(child).includes(ctx.tierName)) return refuse('wrong-tier');
  const who = whoOf(ctx, person, child);
  if (type === 'purge') return refuse('purge-needs-target');
  const check = checkFor(rule, op);
  if (!check) return refuse(`op-not-allowed:${op}`);
  return check(who, s) ? { ok: true } : refuse(`not-authorised:${op}`);
}

/** Whether `item` is the `device` item of the device `author` (06 §4: `deviceItemId`); false for anything that is not a device key. */
function isOwnDeviceItem(author: string, item: string): boolean {
  try { return deviceItemId(author) === item; } catch { return false; }
}

export function authorityFor(ctx: AuthorityContext): Authorise {
  return (f, op, s) => {
    // 02 §3 (M4 task 10): signer-only is a guardian's profile on a shared tablet, whose `device` fact lives in the guardian's vault. A `device` fact in a
    // child's vault carrying the marker is refused, written or received.
    if (f.content.type === 'device' && ctx.family.children.has(ctx.vaultOwner) && f.content.set !== undefined && Object.hasOwn(f.content.set, 'signer_only')) return refuse('signer-only-child');
    // Only the marked device itself may mark its `device` fact signer-only (M4 task 10): another device, even a compromised one of the same guardian, could
    // otherwise cut a device off from every root and epoch. Refused when written and when received.
    if (f.content.type === 'device' && f.content.set !== undefined && Object.hasOwn(f.content.set, 'signer_only') && !isOwnDeviceItem(f.author, f.content.item)) return refuse('signer-only-not-self');
    // 02 §1, §4 (M5 task 10a): what a removal reminder names. Another device of the same adult could otherwise point the owner at the wrong connection. Refused when written and when received.
    if (f.content.type === 'device.session' && !isOwnDeviceItem(f.author, f.content.item)) return refuse('session-not-self');
    // Named calendars (spec 09 §14): `shared` is set or cleared only by a device of the vault owner (part B writes it in the same batch as the share). Refused when written and when received.
    if (f.content.type === 'cal.calendar' && f.content.set !== undefined && Object.hasOwn(f.content.set, 'shared') && ctx.personOfDevice(f.author) !== ctx.vaultOwner) return refuse('calendar-shared-not-owner');
    return decide(ctx, f.author, f.content.type, op, s);
  };
}

/**
 * A `purge` fact is allowed to whoever has `tombstone` authority on the item being purged
 * (spec 06 §4 purge row: a purge deletes events, so it needs delete rights, not edit rights):
 * the target type's tier check and `tombstone` rule, against the target's state. Types with no
 * tombstone rule (`device`, `batch`, `family`, `vault.config`, `timestamp`, `settings`,
 * `child.policy`) are therefore never purgeable. The caller (M1b) resolves the target item and
 * passes its folded state; the target type is `targetState.type`. The fact must really be a
 * `purge` and must name that item.
 */
export function authorisePurge(ctx: AuthorityContext, f: FoldInput, targetState: ItemState): Decision {
  if (f.content.type !== 'purge') return refuse('not-a-purge');
  if (f.content.set?.item !== targetState.item) return refuse('purge-target-mismatch');
  // spec 06 §4 purge row: tombstone authority on the item.
  return decide(ctx, f.author, targetState.type, 'tombstone', targetState);
}

/**
 * True when `author` passes `type`'s `tombstone` rule whatever the item's creators are, so no later `create` can
 * overturn the deletion (spec 05 §7 condition 2): a guardian's device for a child's to-do, the owner for an adult's,
 * and the type's own rule for the types whose rule ignores the creators. For a purge, pass the target item's type.
 * False for an unknown device, a type with no tombstone rule (including `purge` itself) or a tier the type can't use.
 */
export function tombstoneCreatorFree(ctx: AuthorityContext, type: string, author: string): boolean {
  const person = ctx.personOfDevice(author);
  if (person === null || !Object.prototype.hasOwnProperty.call(RULES, type)) return false;
  const rule = RULES[type as FactType];
  const check = rule.tombstoneFree ?? rule.tombstone;
  if (!check) return false;
  const child = ctx.family.children.has(ctx.vaultOwner);
  if (!rule.tiers(child).includes(ctx.tierName)) return false;
  // No state: a creator-free check never reads it.
  return check(whoOf(ctx, person, child), null);
}
