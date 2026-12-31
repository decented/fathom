// As in the 0.4.0 release, unchanged but for where the imports are: a family's other device may still judge by these rules.
import { validConnection } from '../../../src/lib/core/facts/connection';
import { validCalShareSet } from '../../../src/lib/core/facts/cal-share';
import { parseRRule } from '../../../src/lib/core/calendar/recurrence';
import { isCalendarDate } from '../../../src/lib/core/calendar/wall-time';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex, HEX32, HEX64, toHex } from '../../../src/lib/core/bytes';
import { type FactContent, isPlainObject } from './content';
import type { FactType } from '../../../src/lib/core/facts/types';

// spec 02 §4: a cut is `<n>:<batch id>` (n ≥ 1) or `0`.
export const CUT_RE = /^(?:0|[1-9]\d{0,8}:[0-9a-f]{64})$/;

export function cutPosition(cut: string): number {
  return cut === '0' ? 0 : Number(cut.slice(0, cut.indexOf(':')));
}

// spec 06 §4: a device fact's item is the first 32 hex of SHA-256(device pubkey).
export function deviceItemId(devicePubkey: string): string {
  return toHex(sha256(fromHex(devicePubkey, 32))).slice(0, 32);
}

type Set_ = Record<string, unknown>;

function onlyKeys(set: Set_, allowed: readonly string[]): boolean {
  return Object.keys(set).every((k) => allowed.includes(k));
}

function str(x: unknown, max: number): boolean {
  return typeof x === 'string' && x.length > 0 && x.length <= max;
}

// spec 02 §4; 06 §4: a removal is permanent, so it is only ever set to a valid
// `{ cut, by }` value (never cleared with null) and carries the identity event when by is 'identity'.
function validRemoval(r: unknown): boolean {
  if (!isPlainObject(r)) return false;
  if (typeof r.cut !== 'string' || !CUT_RE.test(r.cut)) return false;
  if (r.by === 'device') return onlyKeys(r, ['cut', 'by']);
  if (r.by === 'identity') return isPlainObject(r.event) && onlyKeys(r, ['cut', 'by', 'event']);
  return false;
}

// spec 06 §4 device row: editable fields and their shapes.
// `signer_only` (M4 task 10): a guardian's signer-only profile on a shared tablet (02 §3); only `true`, so an edit can never clear it.
const DEVICE_EDITABLE = ['label', 'platform', 'removal', 'statement', 'cosign', 'signer_only'] as const;

// spec 06 §4 device row: shapes shared by create and edit (null is never valid).
function deviceShape(set: Set_): boolean {
  if ('label' in set && !str(set.label, 64)) return false;
  if ('platform' in set && !str(set.platform, 32)) return false;
  if ('removal' in set && !validRemoval(set.removal)) return false;
  if ('statement' in set && !isPlainObject(set.statement)) return false;
  if ('cosign' in set && !isPlainObject(set.cosign)) return false;
  if ('signer_only' in set && set.signer_only !== true) return false;
  return true;
}

// spec 03 §5: the OpenTimestamps proof is standard base64 (length a multiple of 4, as fromBase64 requires).
function base64ish(x: unknown, max: number): boolean {
  return typeof x === 'string' && x.length > 0 && x.length <= max && x.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(x);
}

/**
 * spec 06 §3: the types whose fields carry security meaning have exact `set` shapes: an unknown key refuses the fact
 * (adding a field needs a format version bump). Every other type ignores unknown keys.
 */
export const EXACT_SHAPE_TYPES: ReadonlySet<FactType> = new Set<FactType>(['connection', 'device', 'device.session', 'batch', 'timestamp', 'family', 'vault.config', 'purge', 'portfolio', 'cal.share']);

// spec 06 §4 "Feature field shapes": length limits count UTF-16 code units (JS string length); "≤ N" includes 0.
function strMax(x: unknown, max: number): x is string {
  return typeof x === 'string' && x.length <= max;
}

// spec 06 §4: ids are 32 lowercase hex.
function isId(x: unknown): boolean {
  return typeof x === 'string' && HEX32.test(x);
}

function idList(x: unknown, max: number): boolean {
  return Array.isArray(x) && x.length <= max && x.every(isId);
}

function posInt(x: unknown): boolean {
  return typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
}

// spec 06 §4: dates are `YYYY-MM-DD`; read as a real calendar date (month 1-12, day within the month, leap years).
function isDate(x: unknown): boolean {
  if (typeof x !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(x);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // Years 0001-9999, as calendar dates (06 §4): there is no year 0000.
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;
  return d <= days;
}

// spec 06 §4 portfolio row (10 §3): an exact shape, judged per set. Written with its own helpers so the shared feature-shape code is untouched.
const PORTFOLIO_KEYS = ['title', 'date_from', 'date_to', 'items', 'notes', 'include_media'] as const;
const PORTFOLIO_REQUIRED = ['title', 'date_from', 'date_to', 'items'] as const;

// A map from item id to a value, its ids inside `items` wherever the same set carries `items` (an edit that changes one side alone is judged by its own keys).
function portfolioMap(x: unknown, set: Set_, ok: (v: unknown) => boolean): boolean {
  return isPlainObject(x) && Object.entries(x).every(([k, v]) => isId(k) && ok(v) && (!Array.isArray(set.items) || set.items.includes(k)));
}

function portfolioKey(k: (typeof PORTFOLIO_KEYS)[number], v: unknown, set: Set_): boolean {
  switch (k) {
    case 'title': return str(v, 200);
    case 'date_from': return isDate(v);
    // `from` is not after `to`, where the same set carries both.
    case 'date_to': return isDate(v) && !(typeof set.date_from === 'string' && set.date_from > (v as string));
    case 'items': return idList(v, 500) && new Set(v as unknown[]).size === (v as unknown[]).length;
    case 'notes':
      return (
        isPlainObject(v) &&
        onlyKeys(v, ['overall', 'items']) &&
        (!('overall' in v) || strMax(v.overall, 4000)) &&
        (!('items' in v) || portfolioMap(v.items, set, (x) => strMax(x, 2000)))
      );
    case 'include_media': return portfolioMap(v, set, (x) => typeof x === 'boolean');
  }
}

function validPortfolio(c: FactContent, set: Set_): boolean {
  if (!onlyKeys(set, PORTFOLIO_KEYS)) return false;
  if (c.op === 'create' && !PORTFOLIO_REQUIRED.every((k) => Object.hasOwn(set, k))) return false;
  return PORTFOLIO_KEYS.every((k) => {
    if (!Object.hasOwn(set, k)) return true;
    const v = set[k];
    // `null` clears `notes` or `include_media` in an edit; it is refused anywhere else.
    if (v === null) return c.op === 'edit' && (k === 'notes' || k === 'include_media');
    return portfolioKey(k, v, set);
  });
}

// spec 06 §4 deadline rule (08 §1): `{ kind: 'none' }` or `{ kind: 'hard'|'soft', date, time?: 'HH:MM', tz?: ≤ 64 }`.
// tz is checked by shape (a zone-name charset), not against the IANA database: the check must not depend on the runtime.
function validDeadline(d: unknown): boolean {
  if (!isPlainObject(d)) return false;
  if (d.kind === 'none') return true;
  if (d.kind !== 'hard' && d.kind !== 'soft') return false;
  if (!isDate(d.date)) return false;
  if ('time' in d && !(typeof d.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(d.time))) return false;
  if ('tz' in d && !(typeof d.tz === 'string' && d.tz.length >= 1 && d.tz.length <= 64 && /^[A-Za-z0-9_+\-/]+$/.test(d.tz))) return false;
  return true;
}

// spec 06 §4 media reference (07 §5). A poster is a `photo` reference with no poster of its own.
function validMediaRef(m: unknown, isPoster = false): boolean {
  if (!isPlainObject(m)) return false;
  if (!isId(m.media_id)) return false;
  if (m.type !== 'photo' && m.type !== 'audio' && m.type !== 'video') return false;
  if (!strMax(m.mime, 100)) return false;
  if (!posInt(m.size)) return false;
  if (typeof m.sha256 !== 'string' || !HEX64.test(m.sha256)) return false;
  if (typeof m.key !== 'string' || !HEX64.test(m.key)) return false;
  if ('width' in m && !posInt(m.width)) return false;
  if ('height' in m && !posInt(m.height)) return false;
  if ('duration_s' in m && !(typeof m.duration_s === 'number' && Number.isFinite(m.duration_s) && m.duration_s >= 0)) return false;
  if ('poster' in m) {
    // spec 06 §4: video only; a photo reference with no poster of its own.
    if (isPoster || m.type !== 'video') return false;
    const p = m.poster;
    if (!validMediaRef(p, true) || (p as Set_).type !== 'photo') return false;
  }
  if ('transcript' in m) {
    // spec 06 §4: audio and video only.
    if (m.type === 'photo' || !strMax(m.transcript, 100000)) return false;
  }
  return true;
}

// spec 06 §4 entry row: `media` is ≤ 20 references, at most 10 of them photos.
function validMedia(x: unknown): boolean {
  if (!Array.isArray(x) || x.length > 20 || !x.every((m) => validMediaRef(m))) return false;
  return x.filter((m) => (m as Set_).type === 'photo').length <= 10;
}

// spec 06 §4 entry row: `turns` is ≤ 200 of `{ from, text ≤ 10,000, node? ≤ 200 }`; unknown keys in a turn are ignored.
function validTurns(x: unknown): boolean {
  return (
    Array.isArray(x) &&
    x.length <= 200 &&
    x.every(
      (t) =>
        isPlainObject(t) &&
        (t.from === 'fathom' || t.from === 'ai' || t.from === 'person') &&
        strMax(t.text, 10000) &&
        (!('node' in t) || strMax(t.node, 200)),
    )
  );
}

// Calendar facts store wall values honestly (09 §4), without consulting Intl or any zone database.
// Unknown nested keys are ignored like those in other feature values (06 §3).
function validCalendarTime(value: unknown): boolean {
  if (!isPlainObject(value) || typeof value.date !== 'string' || !isCalendarDate(value.date)) return false;
  const hasTime = Object.hasOwn(value, 'time');
  const hasZone = Object.hasOwn(value, 'tz');
  if (!hasTime) return !hasZone;
  return hasZone && typeof value.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    && typeof value.tz === 'string' && /^[A-Za-z0-9_+\-/]{1,64}$/.test(value.tz);
}

function validCalendarRule(value: unknown): boolean {
  if (!strMax(value, 1024) || value.length === 0) return false;
  try { parseRRule(value); return true; } catch { return false; }
}

function validParticipants(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 50 && value.every((person) => typeof person === 'string' && HEX64.test(person));
}

function validReminders(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 10 && value.every((minutes) => typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes >= 0 && minutes <= 2_147_483_647);
}

interface FeatureKey {
  required: boolean;
  ok: (v: unknown) => boolean;
}

const req = (ok: (v: unknown) => boolean): FeatureKey => ({ required: true, ok });
const opt = (ok: (v: unknown) => boolean): FeatureKey => ({ required: false, ok });
/** A length in whole minutes, up to a day. */
const isMinutes = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 1440;
/** A wall-clock time, `HH:MM`. */
const isClockTime = (v: unknown): boolean => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

// spec 06 §4 "Feature field shapes" table. `owner` (project, todo) is handled apart, against the vault owner.
const FEATURE_SHAPES: Partial<Record<FactType, Record<string, FeatureKey>>> = {
  entry: {
    date: req(isDate),
    mode: req((v) => v === 'write' || v === 'guided_tree' || v === 'guided_ai'),
    text: opt((v) => strMax(v, 100000)),
    turns: opt(validTurns),
    title: opt((v) => typeof v === 'string' && v.length >= 1 && v.length <= 80),
    summary: opt((v) => strMax(v, 2000)),
    media: opt(validMedia),
    project_ids: opt((v) => idList(v, 50)),
    event_ids: opt((v) => idList(v, 50)),
  },
  project: {
    title: req((v) => typeof v === 'string' && v.length >= 1 && v.length <= 120),
    owner: req(() => true),
    status: req((v) => v === 'active' || v === 'done' || v === 'archived'),
    deadline: req(validDeadline),
    description: opt((v) => strMax(v, 10000)),
    shared: opt((v) => typeof v === 'boolean'),
  },
  todo: {
    title: req((v) => typeof v === 'string' && v.length >= 1 && v.length <= 200),
    owner: req(() => true),
    deadline: req(validDeadline),
    notes: opt((v) => strMax(v, 10000)),
    project_id: opt(isId),
  },
  // Habits (spec 08 §7, 06 §4). `per_week` is how many days a week the person means to do it: 7 is every day.
  habit: {
    title: req((v) => typeof v === 'string' && v.length >= 1 && v.length <= 120),
    owner: req(() => true),
    per_week: req((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 7),
    status: req((v) => v === 'active' || v === 'archived'),
    minutes: opt(isMinutes),
    start: opt(isClockTime),
  },
  // One day a habit was done. Its bound against the fact's signed time is in `validateFactFields`.
  'habit.check': {
    habit_id: req(isId),
    date: req(isDate),
  },
  // One thing in the plan for a day (spec 08 §8). What `kind` asks of `ref_id` and `title` is in `validateFactFields`.
  'plan.block': {
    date: req(isDate),
    kind: req((v) => v === 'habit' || v === 'todo' || v === 'project' || v === 'other'),
    ref_id: opt(isId),
    title: opt((v) => typeof v === 'string' && v.length >= 1 && v.length <= 120),
    start: opt(isClockTime),
    minutes: opt(isMinutes),
    order: req((v) => typeof v === 'number' && Number.isSafeInteger(v)),
    done: opt((v) => typeof v === 'boolean'),
  },
  'cal.event': {
    summary: req((v) => typeof v === 'string' && v.length >= 1 && v.length <= 200),
    start: req(validCalendarTime),
    status: req((v) => v === 'confirmed' || v === 'cancelled'),
    audience: req(isId),
    description: opt((v) => strMax(v, 10000)),
    location: opt((v) => strMax(v, 1000)),
    end: opt(validCalendarTime),
    rrule: opt(validCalendarRule),
    participants: opt(validParticipants),
    reminders: opt(validReminders),
    // Named calendars (spec 09 §14): the item id of a `cal.calendar` in the same vault. Absent, unknown, unreadable or tombstoned reads as the family calendar, so it is no error here.
    calendar: opt(isId),
    // Part C (spec C.2): the opaque source key of a copy of a followed calendar's event.
    source: opt(isId),
  },
  // Named calendars (spec 09 §14, 06 §4): `shared` is `true` or absent (an edit clears it with null); Part B sets it.
  'cal.calendar': {
    name: req((v) => typeof v === 'string' && v.length >= 1 && v.length <= 60),
    audience: req(isId),
    shared: opt((v) => v === true),
  },
  'cal.override': {
    event_id: req(isId),
    recurrence_id: req((v) => typeof v === 'string' && isCalendarDate(v)),
    summary: opt((v) => typeof v === 'string' && v.length >= 1 && v.length <= 200),
    start: opt(validCalendarTime),
    status: opt((v) => v === 'confirmed' || v === 'cancelled'),
    description: opt((v) => strMax(v, 10000)),
    location: opt((v) => strMax(v, 1000)),
    end: opt(validCalendarTime),
    participants: opt(validParticipants),
    reminders: opt(validReminders),
  },
  settings: {
    style: req((v) => v === 'captain' || v === 'journal' || v === 'worklog'),
    // The parts of Today the person hides (spec 15 §2). Names a build does not know are kept and ignored, so an older device never refuses a newer one's list.
    today_hidden: opt((v) => Array.isArray(v) && v.length <= 32 && v.every((x) => typeof x === 'string' && /^[a-z][a-z-]{0,31}$/.test(x)) && new Set(v).size === v.length),
  },
};

/** The vault a fact sits in, as far as field rules need it (spec 06 §4 feature field shapes). */
export interface FieldVault {
  /** The vault owner's pubkey. */
  owner: string;
  /** True when the owner is a child in the family record. */
  child: boolean;
}

// spec 06 §4 "Feature field shapes": a known key outside its shape refuses the fact; so does a create missing a required
// key, `null` on a required key, an `owner` other than the vault owner, and `shared` in a child's vault (08 §2).
function validFeature(c: FactContent, shapes: Record<string, FeatureKey>, vault: FieldVault): boolean {
  const set = c.set ?? {};
  if (c.op === 'create') {
    for (const [k, s] of Object.entries(shapes)) if (s.required && !Object.hasOwn(set, k)) return false;
  }
  for (const [k, s] of Object.entries(shapes)) {
    if (!Object.hasOwn(set, k)) continue;
    const v = set[k];
    // spec 06 §4 owner rule: `owner` equals the vault owner; so an edit that carries it can only repeat it, never change it.
    if (k === 'owner') {
      if (v !== vault.owner) return false;
      continue;
    }
    // spec 06 §4: `null` clears an optional key (edit only) and is refused for a required one; a create sets real values.
    if (v === null) {
      if (s.required || c.op !== 'edit') return false;
      continue;
    }
    if (!s.ok(v)) return false;
  }
  // spec 06 §4 project row; 08 §2: `shared` is adults only, so the key is refused in a child's vault whatever its value.
  if (c.type === 'project' && vault.child && Object.hasOwn(set, 'shared')) return false;
  return true;
}

/**
 * Shape check for every fact type (spec 06 §3-4): exact shapes for the security types, the feature field shapes of
 * 06 §4 for `entry`, `project`, `todo`, `settings` and calendar facts (09 §4–5). `vault` is the vault the fact sits in (owner and child-or-not).
 * `createdAt` is the fact event's `created_at`, the upper bound of a tick's `at`; required, so no caller can skip the bound.
 */
export function validateFactFields(c: FactContent, vault: FieldVault, createdAt: number): boolean {
  // spec 06 §4 todo row: `at` belongs to `tick` and `untick` alone; a positive whole number of seconds, no later than the fact's `created_at` (06 §3 also says a sealer clamps it).
  if (c.at !== undefined) {
    if (c.op !== 'tick' && c.op !== 'untick') return false;
    if (!Number.isSafeInteger(c.at) || c.at <= 0 || c.at > createdAt) return false;
  }
  // Relies on FACT_TYPES/opsFor admitting these ops only for the types that have them;
  // their `set`, if any, is ignored by the fold.
  if (c.op === 'tombstone' || c.op === 'tick' || c.op === 'untick') return true;
  // spec 06 §4 habit.check row: a day can be filled in afterwards but never ahead of time. The signed time is UTC and the day is the person's own,
  // so the bound is the UTC date one day after `created_at`, which is past midnight in every time zone.
  if (c.type === 'habit.check' && typeof c.set?.date === 'string' && c.set.date > new Date((createdAt + 86_400) * 1000).toISOString().slice(0, 10)) return false;
  // spec 06 §4 plan.block row: a habit, a to-do or a project is named by its id, anything else by its title; neither changes afterwards.
  if (c.type === 'plan.block') {
    const set = c.set ?? {};
    if (c.op === 'create' && (set.kind === 'other' ? typeof set.title !== 'string' || Object.hasOwn(set, 'ref_id') : typeof set.ref_id !== 'string')) return false;
    if (c.op === 'edit' && (Object.hasOwn(set, 'kind') || Object.hasOwn(set, 'ref_id') || set.title === null)) return false;
  }
  // spec 06 §4: feature types check their known keys and ignore unknown ones (06 §3).
  const feature = FEATURE_SHAPES[c.type];
  if (feature) return validFeature(c, feature, vault);
  // spec 06 §3: only the exact-shape types are checked below; the rest (until their milestones, 06 §4) pass unchecked.
  if (!EXACT_SHAPE_TYPES.has(c.type)) return true;
  const set = c.set ?? {};
  switch (c.type) {
    case 'connection': return validConnection(set, c.op === 'create');
    // Spec 09 B.1: the share's key material, an exact shape.
    case 'cal.share': return validCalShareSet(set, c.op === 'create');
    case 'device':
      // spec 06 §4 device row: create binds the pubkey and the deterministic item id.
      if (c.op === 'create') {
        return (
          typeof set.device === 'string' &&
          HEX64.test(set.device) &&
          c.item === deviceItemId(set.device) &&
          str(set.label, 64) &&
          str(set.platform, 32) &&
          (!('record_version' in set) ||
            (typeof set.record_version === 'number' && Number.isSafeInteger(set.record_version) && set.record_version >= 1)) &&
          onlyKeys(set, ['device', 'record_version', ...DEVICE_EDITABLE]) &&
          deviceShape(set)
        );
      }
      // spec 06 §4 device row: edits never touch `device` or `record_version`.
      return onlyKeys(set, DEVICE_EDITABLE) && deviceShape(set);
    // 06 §4: the public half of a signing session key, nothing else; both ops carry it, since nothing clears it.
    case 'device.session':
      return onlyKeys(set, ['session']) && typeof set.session === 'string' && HEX64.test(set.session);
    // spec 06 §4
    case 'family':
      return onlyKeys(set, ['record']) && isPlainObject(set.record);
    // spec 05 §7: purge is `{ item, ids }`, never targeting its own item.
    case 'purge': {
      const ids = set.ids;
      return (
        onlyKeys(set, ['item', 'ids']) &&
        typeof set.item === 'string' &&
        HEX32.test(set.item) &&
        set.item !== c.item &&
        Array.isArray(ids) &&
        ids.length >= 1 &&
        ids.length <= 500 &&
        ids.every((x) => typeof x === 'string' && HEX64.test(x)) &&
        new Set(ids).size === ids.length
      );
    }
    // spec 06 §4
    case 'batch':
      return onlyKeys(set, ['batch']) && isPlainObject(set.batch);
    // spec 06 §4; 03 §5
    case 'timestamp':
      if (c.op === 'create') {
        return onlyKeys(set, ['batch', 'ots']) && typeof set.batch === 'string' && HEX64.test(set.batch) && base64ish(set.ots, 65536);
      }
      return onlyKeys(set, ['ots']) && base64ish(set.ots, 65536);
    // spec 06 §4
    case 'vault.config':
      if (c.op === 'create') {
        return (
          onlyKeys(set, ['vault', 'roots', 'tiers']) &&
          typeof set.vault === 'string' &&
          HEX32.test(set.vault) &&
          isPlainObject(set.roots) &&
          isPlainObject(set.tiers)
        );
      }
      return onlyKeys(set, ['roots', 'tiers']) && (!('roots' in set) || isPlainObject(set.roots)) && (!('tiers' in set) || isPlainObject(set.tiers));
    // spec 06 §4 portfolio row (10 §3)
    case 'portfolio':
      return validPortfolio(c, set);
    default:
      return true;
  }
}
