# Named calendars (part A)

A guardian or a solo adult can make named calendars ("Swimming", "Park home-ed group") beside the family calendar. Each event is in exactly one calendar; an event with none is in the family calendar. Each named calendar is a layer on Calendar that can be shown or hidden, beside the community layers. The spec is `spec/09-calendar.md` section 14; the fact's shape is in `spec/06` and the checks in `spec/16` section 29. Part B (private shared calendars, `docs/cal-private-calendars.md`) sets `shared` when a calendar is shared and clears it on Stop; its Share screens are built (`docs/cal-private-calendars.md`, "The Share screens"), and the Share button opens them. Part C (sharing a followed calendar with children) is not built here.

## What it does

- **Settings, Calendars** (`/settings/calendars`, adults and guardians, never a child): New calendar (a name and who sees it), Rename, Add children (to who sees it), Delete, and Share, which opens the calendar's Share screen (`/settings/calendars/<calendar>/share`). Share is disabled when sync is off (mode 1), with "Sharing needs sync with relays. Turn on sync in Settings, Storage." Renaming a calendar that is shared first checks the new name against the children's names (B.7).
- **Calendar** shows a switch for each calendar the viewer can read ("Show Swimming") when there is at least one. The row of an event in a named calendar carries the calendar's name, as a community row carries the community's. The event's page names the calendar too.
- **The event form** gains a Calendar select (Family, then the calendars by name), shown when the event's owner has any. A new event always starts in Family. Choosing a calendar sets the audience to that calendar's default. A calendar with `shared` set adds "This calendar is shared by link outside the family." When the event being edited is a copy of a followed calendar's event (it carries `source`, part C) and the chosen calendar is shared, the form also says "Copied from another calendar: not shared by link" (`copyNotShared` in `ui/calendar/share-caps.ts`). It does for "this and following" of a copy too: the new half carries `source` (see `docs/cal-share-with-children.md`).
- **Sharing a followed calendar with children** (part C, `docs/cal-share-with-children.md`) may put its copies in one of the guardian's own named calendars that is not shared by link ("Put the copies in", Family by default). A guardian may still save or move a copy into a calendar shared by link (it is the family's view), but a copy is never published there: the publisher leaves it out, the Share screen counts it ("<N> events copied from other calendars won't be shared."), and neither the caps nor the children's-name check applies to it (`docs/cal-private-calendars.md`).

## What is kept, and where

- **`cal.calendar` fact**, in the owner's vault, in the calendar's own audience tier (`ui/calendar/named.ts` writes it). Fields: `name` (1 to 60 UTF-16 code units; the form trims it), `audience` (a tier id of the owner's vault: the default audience for new events in it, and the tier the fact is sealed under) and `shared` (`true` or absent; an edit clears it with `null`). Only people in that audience can read the name; a guardians-only "Mediation" is never shown to a child. Ops: create, edit, tombstone. Unknown keys are ignored (06 section 3). Registered in `core/facts/types.ts`, `fields.ts`, `authority.ts` and the export coverage list.
- **`calendar` on `cal.event`**: optional, the item id of a `cal.calendar` in the same vault. Absent, unknown, unreadable, tombstoned or another vault's: the event shows as Family (`views/calendar.ts`, `namedCalendars` and `CalendarEventDetail.calendar`). Not an error, so no format bump (06 section 3). Moving an event between calendars is an edit of the field (`null` returns it to Family). An audience change keeps the field. An occurrence override has no calendar of its own.
- **Which calendars are hidden**: device-local, per profile, in the setting `calendar-layers:{profile}` (`{ v: 1, hidden: [<calendar item id>] }`, absent when all are shown; at most 64 ids). Never synced, sent or exported; carried to the new profile id by a re-key; deleted with the profile and by a device removal (`app/calendar-layers.ts`, `app/device-db.ts`).

## Authority

The `cal.calendar` row in `core/facts/authority.ts`:

- Tiers: the audience tier, and none in a child's vault (a child device's calendar is dropped as `wrong-tier`, and a child's device is refused as not a guardian anyway).
- Create: a guardian-bound device of the vault owner. Edit and tombstone: any family guardian's device (the same rule as `cal.event`).
- `shared` is set or cleared only by a device of the vault owner (`calendar-shared-not-owner`), written or received. Part B writes it in the same batch as its share fact (`createShare`, `stopSharing`).
- A tombstone is refused while `shared` is set (stop sharing first). The creator-free form (`tombstoneFree`) ignores the state, so no later create can overturn a deletion.
- A tombstone is also refused while a live event names the calendar, but that is not a fact about one item, and the fold cannot judge it without making an old deletion depend on events that arrive later. It is judged where a deletion is written: `deleteNamedCalendar` counts live events from the model (not from what the viewer may read), and the write carries an `expectedRelatedItems` guard on `cal.event.calendar`, so an event saved into the calendar while the Settings page is open refuses the deletion as stale.

## Layers and the view

`calendarView` and `calendarSources` resolve each event's calendar once, with the same readability rule as the event itself (the fact's tier must equal the calendar's `audience`, and the viewer must be able to read that audience). Hiding is a view only: the Calendar screen drops the rows of a hidden calendar after the view is built (`withoutHidden`), so the view's `exportView`, the reminder plan and the duplicate check still see every event. Hiding is by the calendar the viewer can read, so an event in a calendar this device cannot read is a family row, and stays. Deadlines and log markers are never hidden. There is no family layer to switch off.

## The form

- The select lists the **event owner's** calendars, so a guardian editing another guardian's event chooses among the calendars that event can be in. An event goes only in a calendar of its own vault; the request builders refuse another vault's.
- Choosing a calendar sets the audience to its default (`chooseCalendar` in `ui/calendar/named.ts`): for a new event, the default's children; for your own saved event, only when that does not take a reader away (an event's audience only widens); for another guardian's event, or a single occurrence, the audience is left alone and the calendar field alone changes. If the default audience is not ready for this guardian, the existing words apply ("Only the managing guardian can create a new calendar audience in this version...").
- A save that leaves the calendar as it was says nothing about it (`CalendarValues.calendar` absent), so a calendar this device cannot read is never cleared by an edit. Drafts saved before this have no calendar and read as Family.
- A save into a calendar with `shared` set (or a move into one) first checks the event's words against the children's names, on every guardian's device (B.7, `ui/calendar/share-names.ts`): a match asks "Anyone the code is passed to can see this, and it names Sam." with Save anyway and Edit. A copy of a followed calendar's event is not checked, and its line says it is not shared by link.
- This and following: the new half keeps the form's calendar and the earlier half keeps its own.

## Limits

| What | Limit |
|---|---|
| Named calendars in one vault | 32 (counted from the model; tombstoned ones do not count) |
| Calendar name | 1 to 60 characters |
| Hidden marks kept on a device for a profile | 64 (the oldest fall out) |

## Decisions

- **Who may make one.** Anyone who may create events (`canCreateCalendarEvents`, 09 section 11), in their own vault. A guardian who may not (not managing, and no audience of their own yet) is told so in the existing words. Rename and delete work on any family guardian's calendar by the authority row; the Settings page lists the viewer's own.
- **A new audience is made the way the event form makes one** (`beginAudience`): the first calendar of a solo adult sets up their calendar, with the same confirmation the first event shows.
- **Default audience can only widen**, like an event's: removing a reader needs a revocation lifecycle there is none of. It is a reissue into the new tier (an owner-authored create, then a purge of the old facts), and is refused while the calendar is shared.
- **Duplicate names are allowed.** The spec names no uniqueness rule.
- **Delete is refused before it is offered** when events are in the calendar or it is shared, with a message; otherwise a confirmation.
- **No family layer.** Family is every event in no named calendar. Only named calendars have a switch.
- **Share** opens the Share screen in mode 2 and is disabled in mode 1 with B.2's words (part B).

## Evidence

Local tests only. Nothing here was run on a phone, a desktop or Android build, or against a real relay. The initial JavaScript size was not measured: the layer controls and the Settings page load when they are used, as the community layer does.

- Unit tests: `src/lib/core/facts/calendar-named.test.ts` (field shapes, the authority row: a child device's drop, the tombstone refusals, `shared` owner-only), `src/lib/views/calendar-named.test.ts` (the Family fallback for absent, unknown, tombstoned, other-vault, unreadable and mismatched-tier calendars; the layer as view only, with export, reminders and sources unchanged), `src/lib/app/calendar-layers.test.ts`, `src/lib/ui/calendar/named.test.ts` (create, rename, the limit, delete guards, default audience, the editor select rules, the form and its drafts), and the Settings section list in `src/lib/ui/settings/sections.test.ts`.
- Browser check (`test/e2e/calendar-named.spec.ts`): make a calendar, see Share disabled with the sync-off words, add an event to it, its row label, hide and show the layer (the export still has the event; the choice survives a reload), rename, and a refused delete while the calendar has an event.
