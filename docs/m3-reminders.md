# Browser reminders as built

Reminders are an explicit, per-profile device preference, off by default. Settings → Reminders is available to adults and children for their own current profile. A person must select **Enable reminders and allow notifications** to opt in. Browser permission alone never opts another profile in. Switching/locking/hiding while the permission prompt is pending discards the consent result. The notice states that this browser and visible tab must stay open and that browser limits may delay delivery.

### When a setting cannot be applied

- If the browser withdraws permission after opt-in, Settings shows reminders as paused. When the browser can ask again, **Ask for notification permission** requests permission without rewriting the profile choice. If notifications are blocked, the page directs the person to the browser settings. **Turn reminders off** remains available even when the browser has no notification service.
- If the device cannot read the saved choice, delivery pauses. A retry reads the same profile again. The time selector stays disabled until the read succeeds. Missing settings start with reminders off. Damaged settings also fall back to off, with a warning. Only an explicit change replaces them.
- Turning reminders off stops delivery immediately in the open session. If the setting cannot be saved, the page warns that reminders could start again after reopening the profile. **Try turning reminders off again** retries that choice. The time selector cannot overwrite it in the meantime. If a time change fails, the selector returns to the saved time.

### Delivery

The pure planner consumes the current person's readable calendar projection and readable live project/todo deadlines. Audience reads use the actual session's authenticated exact-epoch capability through app/audience-access. It never reads a sibling's data merely because a guardian session has keys in a combined snapshot. No log body participates. Notifications expose a generic Fathom title and the accessible event/deadline summary in the body, as disclosed in Settings.

Event offsets use the saved list; an explicit empty list means none. Old events omitting reminders use the per-profile default (initially 60 minutes). Timed reminders use the event instant. All-day reminders subtract civil wall minutes from 09:00 in the device timezone, then resolve that local time to an instant. A 1,440-minute offset therefore stays at the previous day at 09:00 across clock changes; a nonexistent local target produces an explicit issue. Timed offsets remain elapsed minutes. Hard deadlines remind at 09:00 on the previous day and due day; soft deadlines only on the due day. A guardian sees a child's soft deadlines on the calendar without receiving notifications for them (spec 08 `6). Completed deadlines do not remind. The planner looks ahead seven days and catches up only the previous 60 seconds. It searches a bounded window adjusted to readable event offsets, including moved overrides. Offsets above one year and pathological projection limits produce an explicit warning rather than silent omission; the current editor offers at most one day. The scheduler replans every minute and on snapshot/focus/visibility changes.

Only the visible, open, unlocked actual profile in the writer tab can deliver. Hide/lock/profile close/switch/read-only status, or loss of consent or permission, cancels timers and closes already-shown notification handles. A routine refresh replaces only the timers: a reminder already shown stays up and still opens its item. Each timer rechecks a fresh snapshot, authority and permission after asynchronous work. Refreshing the same active session replaces its timers while allowing an in-flight delivery claim to finish once. A stop or loss of consent invalidates the claim. Delivery claims contain only opaque hashes and due times in local device settings, persisted before showing; reopening cannot repeat a claimed occurrence. A failed show after claim can lose a reminder instead of duplicating it. This is a best-effort visible-page scheduler, with no service-worker/background/push delivery and no guarantee while the browser suspends a tab.

Preference and opaque claim keys are carried through same-device rekey and deleted by profile removal. No database schema migration was required. Claim pruning retains up to 30 days/2048 IDs; an individual plan caps at 512 reminders and surfaces a warning if exceeded. Notification navigation is gated to the still-active profile session, not to the plan the reminder was shown under.

## Suggested spec clarifications

- A child may opt their own actual profile into browser reminders; this is a local consent setting, not guardian/family administration.
- Web delivery requires a visible, unlocked writer tab, and pauses while hidden or closed.
- All-day event reminders anchor at local 09:00; an offset of 1,440 means the previous day at 09:00. Explicit `[]` disables event reminders, while absent old data uses the local default.
- Completed live deadlines remain visible in Calendar but do not schedule new reminders.
- Foreign event offsets above one year currently show an unavailable-reminders warning; broader offset support remains a declared limitation.

## Verification

Tests for the planner, scheduler, browser adapter and host cover exact-epoch audience privacy, completed deadlines, explicit empty offset lists, stable delivery identities, fresh-snapshot checks, duplicate suppression, lock/profile/visibility changes during awaited operations, and explicit permission consent. Civil day-before offsets are checked across both spring and autumn clock changes, alongside a target inside a nonexistent clock-gap time. Timed offsets retain elapsed-time behavior.

Shared memory and browser DeviceDb tests verify that removing one profile deletes only its reminder keys. The rekey tests cover migration of preferences and claims. Run `npm run e2e:flows -- test/e2e/reminders.spec.ts --workers=1` for per-profile consent, recovery after a read or write failure, keyboard retry and changes to browser permission or availability.

Delivery ids are HMACs under a key derived from the profile's device secret (`Fathom.reminderIdKey()`; `docs/m5-android-reminders.md`), no longer a plain hash of the viewer, entry and time.

On the Android app the same plan is also handed to native alarms for reminders while the app is closed, with generic text only: see `docs/m5-android-reminders.md`.
