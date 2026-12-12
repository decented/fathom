# M3 calendar fact data layer

Scope: fact registry, field acceptance, guardian authority, explicit generic-export coverage, and conservative model purge guard. No calendar audiences, new key lookups/delivery, SaveRequest changes, views, UI or calendar write paths are added. This is a safe foundation slice; it does not complete the family calendar.

## Sources and exact stored shape

Spec 06 §3/§4 and 09 §2/§4/§5/§6 govern these decisions. The spec 06 feature-shape table is reconciled with the bounds and JSON choices below. They follow the foundation API in `src/lib/core/calendar` and preserve iCalendar field names in storage.

- `cal.event`: create/edit/tombstone. The event's stable `event_id` is the fact's existing 32 lowercase hex `item`, as spec 06 §3 requires. There is no second authoritative `set.event_id`; unknown fields with that name are ignored by feature acceptance and must never replace the wire item in a projection.
- Required on event create: `summary` (string, 1–200 UTF-16 code units), `start` (calendar-time shape below), `status` (`confirmed` or `cancelled`), `audience` (32 lowercase hex tier id).
- Optional: `description` (string, 0–10,000 code units), `location` (string, 0–1,000), `end` (calendar time), `rrule` (supported RRULE string, 1–1,024), `participants` (0–50 identity pubkeys, each 64 lowercase hex; repetitions allowed), `reminders` (0–10 offsets in whole minutes, each integer 0–2,147,483,647; repetitions allowed). No inferred default reminder offsets are inserted into stored facts.
- Calendar time is either `{date}` or `{date,time,tz}`. Date is a real proleptic Gregorian date in `0001-01-01` through `9999-12-31`. Time is exactly `HH:MM`, 00:00–23:59. Timed values require `tz`; date-only values refuse `time` and `tz`. Zone name is checked by the spec 06 character shape, 1–64 of `A-Za-z0-9_+-/`, never by a runtime database. Unknown nested keys are ignored. All-day inclusive-end semantics and timed exclusive ends are the foundation/projection contract; acceptance checks each value's shape without computing instants.
- RRULE is the foundation's strict v1 string subset: uppercase `FREQ=DAILY|WEEKLY|MONTHLY|YEARLY`, optional positive 32-bit `INTERVAL`, weekly-only `BYDAY` of unique weekday names, and either positive 32-bit `COUNT` or inclusive `UNTIL` date. UNTIL accepts basic `YYYYMMDD` or ISO `YYYY-MM-DD`; malformed, duplicate or unsupported parts are refused. This parser uses no Intl or zone database. No recurrence expansion is done during acceptance.
- `cal.override`: create/edit/tombstone, with its own stable random `item`. Required on create: `event_id` (the series' 32 lowercase hex wire item), `recurrence_id` (the occurrence's original local calendar date). Optional: `summary`, `description`, `location`, `start`, `end`, `participants`, `reminders`, `status`, with the same shapes as above. Status may be omitted to inherit the series; `status: cancelled` alone alongside the two required reference fields cancels an occurrence. Overrides have no recognized audience or RRULE of their own; their tier and recurrence behavior come from the series.
- `cal.calendar` (named calendars; see `cal-named-calendars.md`): create/edit/tombstone, with its own random `item`. Required on create: `name` (1–60 code units), `audience` (32 lowercase hex tier id, the tier it is sealed under and the default audience for events in it). Optional: `shared` (`true`; null in an edit clears it). Never in a child's vault.
- `cal.event` also takes an optional `calendar` (32 lowercase hex): the item id of a `cal.calendar` in the same vault. Absent, unknown, unreadable or tombstoned, the event is in the family calendar; this is not an error and needs no format bump.
- As for every feature type, a create must carry each required key, and known-key null is refused. Edits may carry any subset, checked by the same shapes; null clears optional keys and refuses required keys. Unknown feature keys are ignored. Tombstones have no field payload requirement. The unchanged generic parser keeps the original `item`; edits and replacements do not generate IDs.
- These are field-shape rules, not a calendar view or key policy: acceptance does not query member existence, resolve a series, validate participant/audience membership, compare audience text to the wire tier id, convert endpoints to instants, or expand overrides. Future audience adapters must use authenticated actual tier configuration and the wire item, never untrusted convenience fields or unknown keys. Runtime unsupported zones and endpoint/series inconsistencies must be surfaced at the projection boundary rather than silently repaired.

## Future projection identity and conflict policy

The fact `item` stays raw and stable. A combined-family domain projection must qualify its opaque `CalendarEvent.eventId` (and deadline IDs) with authenticated vault owner plus item, since distinct vaults may legitimately or adversarially reuse the same raw item ID. Resolve each override's `event_id` within its actual source vault first, then give it the parent's qualified domain identity. Never join on a global raw item ID. The ICS UID encoder already supports opaque qualified IDs.

Independent random `cal.override` items can target the same `(vault,series,recurrence_id)`. The foundation refuses duplicate projected overrides. A future calendar adapter therefore needs an explicitly defined deterministic conflict-resolution policy, or a reviewed occurrence-identity protocol, before passing folded overrides into expansion/export. This field slice does not invent that policy.

## Authority

- Both types are permitted only in `audience` tiers of a guardian's vault. A child or arbitrary unknown adult vault is refused, even if the author is a guardian.
- Every author must be a device bound to a current family guardian. A guardian who bound a child's device does not make that child's device guardian-bound.
- Initial `cal.event` create requires the guardian vault owner's device. `replace` (later create), edit and tombstone allow any family guardian's device.
- `cal.override` create, replace, edit and tombstone allow any family guardian's device in the guardian audience vault.
- `cal.calendar` is judged like `cal.event` (audience tier of a guardian's vault; create by the vault owner's guardian-bound device; edit and tombstone by any family guardian's device), with two additions: `shared` may be set or cleared only by a device of the vault owner, and a tombstone is refused while `shared` is set. That no live event names a calendar is judged where a deletion is written, not in the fold.
- Generic purges continue to require the target's tombstone authority; calendar purge and creator-free deletion therefore allow current family guardians, never children or outsiders.
- The creator prepass remains unchanged: it collects only authors passing the initial-create rule, regardless of order or a preceding tombstone. Accepted replacements add their authors afterwards. No content field or other fact type supplies calendar origin authority.

## Origin-proof blocker and proposed conservative purge rule

Spec 09 §3 permits another guardian to reissue an event while spec 06 §4 permits only the vault owner to first-create it. If the only owner-authored creates are physically purged, the remaining other-guardian create fails cold receipt/restore as an unauthorized initial create. In-memory `creatorFactId` and a deletion barrier's `(id,author,c,l)` are not durable authenticated event-origin proof. A guardian-authored purge that names an old ID cannot prove that old ID was an owner-authorized calendar create. Never broaden initial-create authority to any guardian or trust an unsigned author claim.

Until a separately specified authenticated durable provenance protocol exists, the model conservatively refuses a calendar purge whose prospective remaining facts do not still accept the retained latest reissue. The exact refusal is `purge-would-lose-calendar-origin`. No calendar candidate fact is marked deleted before this test passes. Previously applied purges are included in the prospective removal set, so two purges cannot collectively erase the last owner origin. An owner-authored reissue remains independently valid and purgeable; deleting obsolete edits while keeping owner origin also remains valid. Overrides do not need owner-only origin and preserve their series/occurrence reference fields across ordinary reissues.

This refusal preserves current event data; it does not make cross-guardian audience changes safe to ship. Audience changes or rotations that require withholding or erasing the original owner create must use an owner-authored fresh create or wait for reviewed provenance design. Keep audience delivery/reissue UI disabled until that lifecycle and child audience projection are implemented and tested together.

## Remaining removed-guardian lifecycle gap

Authority presently uses the current family record for guardian authors and guardian vault owners, consistently with the current authority API. Removing a guardian can therefore invalidate older `cal.*` facts in that guardian's retained vault, even though spec 09's retention model says their already-readable calendar history remains. This slice does not widen authority, invent historical role claims or add an unauthenticated former-guardian bypass. Before shipping calendar audience/member-removal flows, specify and test authenticated historical guardian membership/vault ownership alongside origin proofs, audience rotations and child projections. Current-member field/authority foundations are safe, but the complete retained-history lifecycle is unresolved.

## Validation

- New field tests cover every required field missing/null, every optional field create-null/edit-clear, bounds, malformed IDs/values/dates/times/zones, supported/refused RRULEs, duplicates, unknown keys and timezone-database independence.
- New authority tests cover guardian vs child/unknown devices, every tier, guardian vs child/unknown-adult vaults, creator prepass, adversarial earlier creates/tombstones, shuffled input and absent-owner cold receipt.
- Signed model tests cover destructive-purge refusal retaining every fact, owner-authored purge and cold ledger/model rebuild with caller-trusted erased sequence rows (not a full encrypted-container restore-path origin proof), cross-guardian cold rejection, edit-only purge, collective purges, spoofed/other-type origin, and override cancellation/reissue identities.
- Registry's formerly non-calendar frozen list and explicit generic export coverage list/tests are intentionally updated.
- Whole-project typecheck, globals and purity pass. Focused consensus/export/calendar suite: 15 files, 488 tests passed (facts, model calendar/existing model, export coverage/container, calendar foundations).

No production audience key mechanism added.
