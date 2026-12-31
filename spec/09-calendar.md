# 09 — Family calendar

The family calendar is where guardians plan. It shows guardians' events, the deadlines of projects and to-dos, and markers for the days people logged. Children see it but don't edit it.

## 1. What appears

| Item | Source | Stored as |
|---|---|---|
| Calendar events | Created by guardians | `cal.event` facts (06) in the creator's vault, under the chosen audience's tier |
| Project deadlines | Drawn from project facts (08) | Not stored on the calendar |
| To-do deadlines | Drawn from to-do facts (08) | Not stored on the calendar |
| Log day markers | Drawn from log entries (07) | Not stored on the calendar |

- Hard deadlines are drawn prominently; soft deadlines faintly; "none" isn't drawn.
- A deadline on the calendar opens its project or to-do directly, and Back returns to the calendar view and day; if the item no longer exists or this profile cannot read it, the link opens the Plan list (decided 24 November 2026; in no trial build yet).
- Log day markers: on a person's own view, a small marker on each day they logged. On a guardian's view, one marker per child who logged that day, in that child's colour. Tapping a marker opens the entry (or the day's list if several). Markers are view-only. They tie planning (the calendar) to record (the log and timeline), which is Fathom's core.
- A solo adult is a family of one: their calendar is the same feature with one guardian.

## 2. Whose vault an event lives in

**Each guardian's events live in that guardian's own vault** (the adult vault, 04). There is no shared family vault. The family calendar is the combined view of every guardian's calendar that the viewer can read.

- Separated or two-household co-parents work naturally: each keeps their own calendar, and the child sees both.
- **Any guardian in the family may edit or cancel another guardian's event.** They write the edit fact into the event creator's vault, encrypted with the tier key they already hold. Receivers accept it under the authority rule in §6.

## 3. Audiences

"Visible to chosen members" uses Dominion tiers in the creator's vault. Each distinct audience is one tier, for example:

| Audience | Members |
|---|---|
| Everyone (default) | All guardians and all children in the family |
| Guardians only | All guardians |
| Guardians + Sam | All guardians and the child Sam |

- Families have few distinct audiences. Fathom creates a tier the first time an audience is used and reuses it afterwards. All guardians are always members, so any guardian can read and edit any event. Guardians' membership comes from the accepted family record, not from the audience's stored member list, so a guardian added later reads and can edit every existing event, including those created before they joined. Each guardian's devices deliver every epoch of each of that guardian's audience tiers to the live devices of every other guardian, as well as of the children chosen for it (04 §5, 06 §6). The stored list decides only which children are members. The removal of any guardian's device moves every other guardian's audience tiers to a new epoch (04 §6). Known limits: until a re-rooted vault's new root is in the family record, other guardians write its events under the old root, which the removed device can read (04 §6); a wrong key delivered by the owner's own device makes another guardian's edits unreadable to others (06 §6). (decided 2026-11-10, review round)
- Saving an event never waits for its audience's keys to reach a child's profile on the same device. That child receives them on its own (15 §3, the child pass; 04 §5), and until then cannot read the event (decided 25 November 2026, after the trial 23 phone run; in no trial build yet).
- An event is stored once, encrypted for its audience's tier.
- Tier ids are opaque random ids. The audience's member list is held inside the vault (04), not on the wire.
- A device without the tier's keys can't read its events. On public relays (mode 2) the ciphertext is fetchable by anyone, so someone outside an audience could see that encrypted items exist in a tier, never what they are. With an own backend (mode 3) the backend serves a tier only to its readers, so outsiders don't even see that.
- In mode 3 the vault owner also publishes a signed **read grant** per tier (06 §7), replaced first when membership changes.

**Keys follow people, both ways:**
- **Joining an audience** (e.g. a new child, a new guardian, or an event's audience widened to an existing tier): the person receives the tier's past epoch keys as well as the current one, so they see events created before they joined. (Dominion's default is forward-only; Fathom delivers the past epochs explicitly, 04.)
- **Leaving an audience** (a guardian removed, or a member taken out of a tier): Fathom rotates the tier (04 §6) and **re-issues future events**: for each event (or series) with an occurrence still to come, it writes one new `create` fact with the event's current fields under the new epoch, then purges that event's old events (05 §7). A device of the person who left that hadn't yet synced them never receives them, and any later change is unreadable to them. Past events stay as they were; the person who left can still read what they already had.
- **Adding people to an event asks first.** Before an event that exists goes to an audience with somebody new in it, Fathom asks "Share this with {names}?" (08 §4 "The question"), names each child, and says how many changed dates of a series go along. The form shows the series alone, so a changed date that another guardian wrote last is shown in full, under "Written by {name}. Look before you share:", and one that another of the person's own devices wrote last under "Added on another of your devices since. Look before you share:". It asks before the audience is set up, and once more before the save if the event or its readers have changed by then. It asks as well when a guardian joined after the form was opened, for whom the event's new words are new: "{names} can read this now. Save your changes for them too?". A new event's form says who will see it, so that isn't asked. The draft of an event keeps who could read it when its form was opened. The other answer is "Go back", to the form as it was (08 §4).
- **Changing one event's audience** writes a fresh `create` with the event's current fields under the new tier, then purges its old events (05 §7), so new members get the whole event and removed ones get nothing further. The event then shows only what is written under the new tier: a change another guardian made meanwhile for the earlier readers is kept but isn't part of it (06 §3 "What an item shows"). A single date of a series is an item of its own, so one changed for the earlier readers after the series moved stays behind whole: it is in the series' list of what was left out (06 §3 "Left out"), with its date, unless the series says the same for that date. So is the one of two changes to the same date, made at once on two devices, that the calendar doesn't draw.

The child pass gives a child the key to a new audience tier in the same open session: it looks again whenever the audience source changes, and after a give that is lost (aborted or skipped) it runs one more round, never more. Known limit: a switch to the child within about a second of the save can still abort the give. The child then gets the key the next time a guardian's profile opens on a device that runs the child pass (decided 2026-11-26, after hosted CI run 45726310008).

## 4. Event fields

Field names follow iCalendar so ICS export loses nothing.

| Field | iCalendar | Notes |
|---|---|---|
| `event_id` | `UID` | The fact item id (06 §3); stable across edits and re-issues |
| `summary` | `SUMMARY` | Title, required |
| `description` | `DESCRIPTION` | Optional |
| `location` | `LOCATION` | Optional free text; no coordinates in v1 |
| `start` | `DTSTART` | Wall time `{date, time, tz}`, or `{date}` for all-day |
| `end` | `DTEND` | Same shape as `start`; optional (default: one hour, or the same day for all-day) |
| `rrule` | `RRULE` | Optional; v1 subset (§5) |
| `participants` | `ATTENDEE` | Optional list of family member ids the event is *for* (draws it in their colour); independent of audience |
| `reminders` | `VALARM` | Default offsets in minutes before start, set by the creator, e.g. `[60, 1440]` |
| `status` | `STATUS` | `confirmed` or `cancelled` |
| `calendar` | — | Optional. The item id of a `cal.calendar` in the same vault (§14). Absent, unknown, unreadable or tombstoned: the event shows as Family. Not exported |
| `source` | — | Optional. Set only on a copy of a followed calendar's event (§13): an opaque 32-hex key naming the source event. Not exported |
| `audience` | — | Tier id (not exported) |

**Time is stored honestly:** local wall time plus its IANA zone name, never a UTC instant alone. An all-day event is a plain date with no zone. A device displays events in its own zone; an event created in another zone shows its original zone on its detail screen.

## 5. Repeating events (v1 subset)

- `FREQ`: daily, weekly, monthly or yearly, with `INTERVAL`.
- Weekly may set `BYDAY` (one or more weekdays). Monthly repeats on the start's day of month; if a month lacks that day (e.g. the 31st), the occurrence is skipped (decided here, matching RFC 5545).
- End: `UNTIL` a date, `COUNT` occurrences, or never.
- **A change to one occurrence** is an override fact keyed by that occurrence's original date (`recurrence_id`, iCalendar `RECURRENCE-ID`). Cancelling one occurrence is an override with `status: cancelled`.
- **A change that no longer fits.** One guardian can move or end a series while another, on a device that has not synced yet, changes one of its dates. When both facts arrive, an override may name a date the series no longer has, or give a time that is all-day where the event is timed (or the other way round). Such an override is left out, and the series is drawn without it, the same way on every device and in the Calendar, Today, reminders, the export and the AI's context. It stays stored, and applies again if the event comes to fit it. The event's page tells a guardian which date's change no longer applies.
- **"Change this and later ones"** ends the old series (an edit setting `UNTIL` to the day before) and starts a new series with a new `event_id`.
- Views and reminders expand repeats locally. Expansion is bounded (decided here: 2 years ahead) so a "never" series stays cheap, and what drawing a window costs follows the window, never the series' age or what its rule says (§11, "Bounded expansion").

## 6. Who may write

- **Only guardian-bound devices may author calendar facts.** A device is guardian-bound when its binding (`device` fact, 02 §2) belongs to a guardian named in the family record. Every receiver checks this: a fact of type `cal.*` signed by a child's device key is dropped on receive, and the backend may also refuse it.
- A guardian may create events in their own vault and edit or cancel any event in any family guardian's vault.
- Children view, don't edit, in v1.

## 7. Reminders

- Reminders are local notifications (14). Each device schedules reminders for the events and deadlines its person can see, using the event's default offsets.
- A child's device reminds the child; a guardian's device reminds the guardian. Personal reminder overrides are Later.
- Deadline reminders (08): hard deadlines remind one day before and on the morning of the day (09:00 local, decided here); soft deadlines on the morning of the day only. A child's soft deadlines are visible to guardians without sending them reminders (08 §6).
- Reminders are rescheduled after every sync that changes an event, and on app start. On Android the same plan, looked at 14 days ahead rather than 7, is handed to the native alarms (14 §4), so they can fire while the app is closed; the notification shows generic words only and the person finds the event in the calendar after unlock. The desktop app takes the same 14-day plan to its shell, which shows the reminders while the app is open and, with the owner's opt-in on, while it is closed (14 §5), as one notification for all of a profile's reminders due together. Locking or hiding the app does not cancel them; turning reminders off, withdrawing the notification permission or forgetting the profile does.

## 8. Views

- **Month**, **week**, **day** and **agenda** (list) views. Phone default: agenda; desktop default: month (decided here).
- In the month a title takes at most two lines, and a day with more than four rows shows four and then how many more, linking to that day. The week is headed with the days it covers.
- An event and its individual dates share one edit draft on this device. Starting another edit offers the unfinished one first. Resuming keeps the draft’s original scope and occurrence. A failed draft check leaves the editor closed. A write failure in the open editor offers the same warning and retry as the journal (07 §7).
- Back from an event, a community event or a journal marker returns to the date and view it came from. The same return target follows creation, capture, editing and saving. A direct link with no calendar context returns to the default calendar. Unfinished events show their draft titles when available.
- On phones the view choices wrap as needed, and wide week and month grids scroll independently of the controls. When there are no followed calendars, the community controls come after the day list.
- Each family member has a colour (set in the family record, 01). Events draw in their participants' colours, or neutral when they have none. Each mark carries the person's initial, so it never rests on colour alone; Today leaves the marks off when everything shown is the viewer's own.
- Filters: by person (show/hide each member's events, deadlines and markers) and by item type (events, deadlines, log markers). A guardian's own calendar starts with everyone; viewing a child starts with that child, and a child starts with themselves. When someone is left out, the closed Filters box says who is shown.
- Event detail: all fields, the audience in plain words ("Guardians and Sam"), who created it and who last changed it. A child's view does not say the audience. Dates are written in words and times as elsewhere in the app; the time zone is shown only when it is not this device's, and a repeated date's original day only when it has moved.
- **Other wording** (decided 2026-12-25): when an event, its single dates included, holds words that aren't drawn (06 §3 "Left out"), a guardian's event page and the form that changes it have at their foot the line of 06 §3 "Other wording on screen". The view says that the family's other guardians can see the list too, where there are others, and which date of a series a piece is for. A child never has the line.
- Children's views have no create or edit controls.

## 9. ICS export

- Any person can export **their own view** (exactly what they can see, with their filters) as an `.ics` file: events with their repeats and overrides, and deadlines as all-day `VEVENT`s marked with `CATEGORIES:deadline`. Log markers are not exported.
- Times use `TZID` with the stored IANA zone; all-day events use `VALUE=DATE`.
- A control character in event or deadline text is written as a space (decided 2026-11-10, review round; as built after an independent review in November 2026); a tab is kept and a line break is escaped. One such character no longer fails the whole export.
- Fathom's calendar facts are Fathom's own private, encrypted fact type, not NIP-52 calendar events (those are public).
- A series too long to tell in full (§11, "Bounded expansion") is left out of the file whole, and the screen names it: "<its name> was left out of the file: its last dates can't be worked out." One such series never stops the rest of the calendar being exported. The notice names only series still visible on this screen. If a series is hidden or no longer in view, report the omission without its title, even if the layer changed after the save. Cancelling the file picker does not report omissions from a file that was never saved. A timed series whose last day ends at a local midnight that a clock change skips is left out and named in the same way, because its `UNTIL` cannot be converted to UTC (§11).
- **ICS import** comes in with capture (§12), as a one-off file import: there is no subscription and no sync. An imported repeat rule that goes beyond the v1 subset is simplified where that keeps the same dates, and refused with an explanation where it does not (decided 2026-11-26, owner; was "not in v1").

## 10. The log is calendar-aware

Today's event titles (that the person can see) go into the log's context: the question tree can ask about them (11), and the AI receives their titles (12 §7). After an event ends, the next log session can ask how it went.

## 11. Integration choices and build status (2026-10-19)

The current local M3 integration adds fixed audience registration and selected-child epoch delivery, explicit tier-id writes, authorized calendar projections, month/week/day/agenda screens, event drafts/detail/editing, filtered ICS and opt-in browser reminders. Today and log context are integrated; final browser gates are being completed. This is a local build checkpoint, not a release. The following precise choices govern the implementation:

- Domain all-day `end` is inclusive; ICS converts it to the following exclusive DATE. An item whose last day is 9999-12-31, the last supported date, has no following date: a one-day item is written without an end, and a longer one with its number of days (DURATION). Timed ends are exclusive; a missing end means one elapsed hour. Timed start/end may have different zones and compare actual instants. The initial occurrence preserves its authored end zone; later occurrences preserve local start time and original elapsed duration, showing the generated end in the start zone. Runtime display support for a stored zone is separate from consensus fact validity.
- Weekly rules use Monday as week start, and BYDAY must include DTSTART's weekday. Invalid month/leap dates and DST-gap repeat starts are skipped without consuming COUNT. Ambiguous starts use the first fold; an explicit start in a gap is refused. All date arithmetic is independent of the host's default zone and clock.
- Expansion selects effective start dates in the event's zone, with an inclusive start and exclusive end, for at most two calendar years. The default limits are 1,000 results and 10,000 candidate steps; exhausting a limit is an explicit error from the expander, never partial output. A screen that can draw part of a series uses the windowed form (below). Display/reminder adapters must account for spanning events and convert to the viewer's zone before final filtering.
- **Bounded expansion (decided 2026-12-10).** A followed calendar's organiser, outside the family, writes the rule, and copies shared with children carry it into the family's own view. So the cost of drawing a series follows the range, never the series' age or what the rule says.
  - **A jump, not a scan.** Every series, counted ones too, jumps straight to the period holding the start of the range. Each candidate carries its index: how many candidates precede it from DTSTART, a nonexistent timed one included. The index is worked out by integer steps (a day of the month past the 28th counts the months that have it by month class and a 400-year leap cycle).
  - **Within COUNT.** An all-day series' index is its occurrence number (`index < COUNT`, exact). A timed candidate in a DST gap does not exist and does not count, so its occurrence number is the index less the gaps before it. An index below COUNT is certainly within it. An index past COUNT by at least the gap margin (four gaps a year since DTSTART: no zone-year in the time zone database has more than two, so a wrong "past the end" cannot follow) is certainly past it. Only the narrow band between asks how many of the candidates before it exist.
  - **The walk and its reach.** For that band, one walk from DTSTART tests each candidate for existence, at about one zone conversion each. It is kept per series (by its start and rule, so a change of summary or overrides does not discard it; at most 8,192 kept, the least recently used dropped first) and resumed where it stopped, never repeated. It goes only as far as the candidate asked about, or to the series' last occurrence, and at most **10,000 candidates**. Within that reach the answer is exact. The reach is at least what the earlier scan reached, so every window that could be drawn before is drawn the same. A caller's candidate limit does not extend it, because the walk is kept per series and must not depend on who asked first; no caller raises it.
  - **Too long to tell.** Past the reach, a window is too long to tell. The expander refuses it with `RecurrenceTooLong` (a range error, message `Recurrence candidate limit exceeded`). A screen that draws what it can uses the windowed form, which returns the occurrences it could tell (those before the reach, and overrides whose place is known) and says the window was too long. The Calendar and Today then say, once for each such series, above the day list: "Can't show the last dates of <its name> here." The family view names the series, and reminders record its dates past the reach as `calendar-unavailable`.
  - **Overrides.** An override whose start date (its own, or its recurrence id) is outside the range costs no zone conversion. Whether each override names an occurrence is told the same way, once per content and per override. One that names none makes the event invalid in every window. One whose place is past the reach affects only a window it could show in (where it is, or where it moves to). Telling this never spends the caller's candidate limit: each override is looked up by index in its own period under a separate budget of its own, fixed at 16 work units (the period with its dates and the next period's start), and its count comes from the kept walk. So a window's answer is a function of the event and the window alone, whatever was asked before and whatever happens to be kept. A family series with many edited dates draws and exports as before.
  - **A followed calendar's walks are bounded per app run.** The Calendar's rows for a followed private calendar (§15) share an allowance of **50,000 zone conversions per follow**, kept in memory until the app restarts. An organiser can give each of 256 series an override just past its COUNT, which asks for a walk of about 10,000 candidates in every window: about 2.6 million conversions (half a minute) on the first draw after each start. With the allowance that is about 56,000 (50,000 of them walks), and 273 on the next draw. Once it is spent, a walk stops where it has got to (always an exact prefix, shared with any family series of the same start and rule, which then carries on exactly). Every date before the band, which needs no walk, is still drawn in full. A window that needs the walk to go further is too long to tell, with the same note as above. An override whose count the allowance cut short is not kept as unknown: it is told again on a later call, and until then it affects only a window it could show in. Events the family wrote (no `source`) never use an allowance. A copy does ("Copies", below).
  - **A followed calendar's look-back is bounded.** A date that began before the days shown and still runs on them has to be looked for, as far back as the series' longest date. The organiser chooses that length, so for a followed private calendar the search goes back over at most **62 of the series' dates** (62 days of a daily series, 62 weeks of a weekly one, and never more than about eight years), and over at most **512 dates** for the whole calendar in one drawing. Everything found is drawn. When a longer date that began before that may still be running, the Calendar says so once for each such series: "Some dates of <its name> began earlier and may still be going on. They can't be shown here." So one mistyped end year neither slows the screen nor hides the rest of its series.
  - **Copies** (§13) carry the organiser's rule and overrides into the family's own view, so the Calendar, Today, reminders, the AI's context, the duplicate check and Export expand a copy as they do any family series, except for the allowance below. A timed counted copy shown just past its COUNT is told by the same kept walk, up to the same reach. Past the reach, the dates that can be told are drawn, the Calendar and Today say the note above, and reminders record the rest as `calendar-unavailable`.
  - **The cost of drawing copies** (decided 2026-12-10). A copy's series is walked under an allowance of **50,000 timezone conversions per app run**. An outside organiser controls a copy's rule and overrides, so this is what stops them making a device work without limit. Events the family wrote (no `source`) are always drawn exactly, up to the reach, and never use an allowance.
  - **Which allowance a copy spends.** On the device that made the copy: its follow's allowance, found through the device-local CopyLink (§13). On any other device (a child's, another guardian's, the same guardian's after a reinstall): the allowance of its bucket, which is the vault owner, the copy's named calendar (or the family calendar) and its audience. These are already on the copy, so nothing is added to its facts. The set of allowances is bounded. At the bound, further buckets share one allowance. No key gets a fresh allowance within one app run.
  - **Everything that expands a copy spends the same allowance:** the Calendar, Today, reminders, the AI's context and Export. Export leaves a cut copy out of the file and names it in "left out" (§9), including a copy with no drawn rows in the range.
  - **Known limit, accepted.** On a device without the link, two follows copied into the same calendar for the same children share one allowance. Once it is spent, a copy can show "Can't show the last dates of … here" although every date is drawn, and a series whose start time falls in a clock-change gap can lose its last date and that date's reminder, until the app restarts. An owner option, not built (17 §9): a per-follow key in the copy's fact, which would let children's devices tell which copies come from one calendar.
  - **Export.** The plain exporter throws `RecurrenceTooLong` for a series too long to tell (an override's place past the reach). The Calendar's Export uses a form that leaves such a series out whole (its master, its overrides and any zone only it needs), names it in "left out" (§9), and never fails the rest.
  - **What is kept.** The verdict of validating an event, its duration and whether each override names an occurrence are kept per content, keyed by the event's JSON up to 512 characters and by its SHA-256 digest past that. At most 8,192 are kept, the least recently used dropped first. That is above a family's working set (its own events, up to 1,024 copies and up to 20 x 256 private-calendar entries), so screens that check and draw the same events on every render pay the zone conversions of an event's overrides once. A field set to `undefined` in an override (which takes the summary away, and is invalid) never shares a verdict with an override that leaves the field out (which keeps the series' own). The parts of an instant in a zone are kept too, at most 8,192 in all. Nothing kept depends on the clock or on a caller's limit, so the result is the same on every run.
  - **Known limit, as built.** The look-back for long occurrences works from dates alone, so a changed date with an end of its own costs no zone conversion unless it is within the search. Whether a counted timed series is certainly past COUNT assumes at most four DST gaps a year. The exact answer without a walk (a shared table of each zone's gaps a year) is not built. Splitting a counted series (this and following) walks it from DTSTART once per action, under its own budget of 100,000.
- Single-occurrence start changes inherit duration unless end is specified. Series cancellation dominates occurrence confirmation. A this-and-following split retains remaining COUNT, uses a new event id, and refuses unresolved following overrides instead of silently dropping them.
- The ICS exporter accepts an already authorized and filtered projection, explicit UTC DTSTAMP, and optional authoritative VTIMEZONE definitions. Default TZID output relies on recipients' IANA databases; it does not invent infinite zone rules from Intl. Lines are CRLF and folded at 75 UTF-8 octets without breaking codepoints. Stable UIDs distinguish event, project and to-do ids; overrides reuse the master UID and original recurrence identity. Audience and creator metadata and log markers are not exported. Timed UNTIL converts the inclusive local date to UTC (its last second there, and never past 9999-12-31T23:59:59Z); a fall-fold endpoint needing its second instant uses DURATION when wall DTEND would misrepresent it.

The fixed-audience implementation resolves child readership through the actual recipient session's exact `(tierId, epochId)` capability; selected children receive authenticated config-derived past/current keys locally, never an owner's private config or root. Event participants are not reader grants. A bad explicit tier selection never falls back to another owner, class or epoch. Unknown/new epochs remain withheld until provisioned. Signed record and private config updates commit together with exact record/item preconditions checked under the write lock.

New audience registration currently requires the managing guardian's own vault. Another guardian may edit any event in its existing audience, which every guardian reads (§3). A guardian who is not managing has no audience of their own to reuse once they join, so in this version they cannot create events; the editor says that only the managing guardian can create one. Preparing a new audience for another guardian awaits the M4 directory update protocol. (decided 2026-11-10, review round) A guardian's device sends or rotates an audience tier only when its own vault's config already holds that tier as an audience; a record version can't make a device treat any other tier as an audience (decided 2026-11-11, review U10). Known limit, as built: two of the owner's devices saving the config at once can overwrite an audience's registration (each config edit replaces the whole `tiers` field, as on main), and that audience then stops being sent until it is registered again. Known limit, as built: a guardian's device that doesn't hold every older root of its vault can't deliver that vault's audience tiers at all (the whole delivery fails `missing-keys`, successor epochs too); a device of the same guardian that holds every root still delivers, so in practice the device that created the audiences sends them. All new events default to all current children plus guardians. Audience sets are immutable in this slice. Selecting a different set creates/reuses another tier; widening an event's audience is owner-only and reissues the master plus its actual same-tier occurrence overrides before purging old facts. Signed cold-reopen tests cover physical erasure. The conservative purge guard in 05 §7 still preserves a cross-guardian replacement's owner proof. Removing/replacing an existing event reader is currently blocked in the UI and in both pre-registration and fresh commit checks. A destination-only purge cannot inform an excluded child: probes show delayed/fresh child profiles can receive and retain the old future event even after the guardian's physical purge. Same-tier edits and audience widening work; new events can choose any valid fixed set. Member removal, readable withdrawal notices/barriers, rotation, cross-device delivery and removed-guardian historical authority remain M4 obligations, rather than being bypassed.

A guardian who leaves an event while its sharing setup is pending can return to Calendar, stop that setup and reopen the saved draft. Discarding the draft also stops the unfinished registration it started. For older drafts without that link, the guardian can stop setup from Calendar. Stopping setup preserves any audience already registered and any event already saved.

Occurrence identity is qualified by owner plus series before projection/export. Competing override items use the greatest accepted last fact (Lamport, then event id), then stable item-id tie-break. Person filters operate on each effective occurrence. Export filtering cancels hidden exceptions to a visible master without retaining hidden metadata; visible exceptions to a hidden master export as qualified standalone events. Calendar drafts use the same encrypted local lifecycle as log drafts, separate draft kinds and a type-qualified target identity. Saves guard the exact accepted base item IDs; stale input is retained for review. Changing a recurrence definition with existing exceptions is refused. This-and-following at DTSTART is treated as an edit of the whole existing series; later splits use a new event id and refuse unresolved following overrides.

Native all-day reminders anchor at 09:00 in the viewer's zone; their offsets are civil wall minutes before that anchor. An explicit empty reminder list disables reminders; omitted legacy offsets use the actual profile's default. Browser delivery is per-profile, off by default, and requires explicit permission plus a visible, unlocked writer tab. Hide, lock, profile switch or writer loss cancels timers and shown handles. A routine re-plan replaces only the timers: a browser reminder already shown stays up and still opens its item. Timers recheck current readable data before showing; persisted opaque delivery IDs avoid duplicates on reopen. The bounded planner looks seven days ahead for the browser and fourteen for the native Android alarms (the limit on planned items is 512 for the browser, 2048 for the native hand-over, of which the app arms the soonest 450 across all profiles), catches up only 60 seconds in the page (the native side keeps a stored reminder that is already due, up to a day past, when a hand-over leaves it out; registers a reminder up to a day late again at an app start and up to an hour late after a restart, an update or a time change; and an alarm that fires shows what it finds unless it is more than 24 hours late), and reports offsets over one year or exhausted limits. Completed deadlines do not remind. Background/push delivery is not built; Android native-shell delivery is (14 §4), and the desktop shell's is not yet. All-day anchors of the native list are computed in the zone current at hand-over and are not recomputed while the app is closed. ICS DATE alarms are nominal midnight-relative durations; DST transitions can shift their clock time compared with native wall-time reminders. Matching authoritative VTIMEZONE definitions remain an optional caller responsibility.

## 12. Capture from posts, posters and files (decided 2026-11-26, owner; roadmap C1, AI reading in M6)

Most family events arrive as a WhatsApp or Facebook post, a link, or a poster on a board. Capture turns each of these into a **draft event**. A guardian checks the draft, picks its audience and saves it. Nothing is ever saved without that check, and a draft that is never saved leaves nothing behind.

- **Ways in.** Fathom is a share target on Android, and on desktop accepts a paste or a dropped file. It takes shared text, a shared link, a shared or newly taken photo, and an `.ics` file. The Calendar screen also gets a "From a post or poster" action. When something shared could not be read, the screen says that alone, and not that it has arrived. A shared file or photo that arrives while the screen is still reading a page or another file is not taken, although the screen says that it is here; it has to be shared again.
- **Reading without AI** (C1). An `.ics` file or attachment is read directly (§9). Plain text is read for dates, times, a place and a link by local rules in the person's locale and time zone. What the rules can't find is left blank for the guardian; it is never guessed. **A repeat is never filled in from a text** (decided 2026-12-23, owner): the review always opens with a single event, on the date the text gives. When the text states a repeat for this event and §5 can hold it exactly, its end included ("football every other Friday", "every Tuesday for six weeks", "every Tuesday from 5 January 2027 to 9 February 2027"), the review asks about it above the save button, in the words of what would be set: "This looks like it repeats: every Tuesday until 9 February 2027." The end is always said, also when there is none ("with no end date"). **Repeat it** sets the repeat, which can then be changed in the ordinary fields; **Just this once** leaves the event as it is. Without an answer it is saved as a single event, and the question says so. Once the guardian has set a repeat by hand, the question goes; the text can still be opened. While the date in the form does not fit what would be set (another weekday, or after its last date), the note takes the question's place. When the text mentions a repeat or a length that §5 can't hold exactly ("term time only", "until Easter", a last date without its year), that may be about something else ("School fair on 12 June 2027. We do this every year"), or that leaves a doubt of any other kind, nothing is offered: the review says beside the repeat field that the post mentions a repeat to check, and the guardian sets it by hand. A number that is not a price, an age, a place or a time, or a word about an end, a break, a course or a part of the year, is such a doubt, also beside an end that was read: a note too many costs less than an offer that is wrong. A text that mentions no repeat gets neither. The text itself can be opened beside the question and beside the note, to check them against. If the guardian chooses to update a saved single event instead, the repeat in the form goes with it, a question not yet answered is asked again there, and a note stays. A saved series is changed one date at a time, as before, and its repeat is not touched. A calendar file states its repeat exactly, so that one is filled in. A calendar file from Outlook may name its time zone in words the IANA database does not have ("GMT Standard Time"): the review then opens with the zone blank for the guardian to choose, and with the end or the last date blank too where it can't be worked out without the zone.
- **Reading with AI** (M6). With an AI connection (12), text and photos are read by the `event_read` task (12 §6), which returns a draft in the same shape. A repeat it returns is asked about in the same way, never filled in. For a text that the local rules leave in doubt, the note is shown instead and nothing is asked. A photo needs a connection whose model accepts images. Before anything is sent, the screen says plainly that the text or image goes to the named provider. Children's profiles never send captures. Capture is a guardian action.
- **Links.** Fathom opens a shared link only when the guardian taps "Read this page". It fetches only that one page and follows no further links. That one fetch is the only new contact (14 §10). The page is not stored; only the draft the guardian saves is kept. A page that refuses or needs a login says so, and the guardian can paste the post's text instead.
- **The draft** fills §4's fields. It keeps the source text or image as a private attachment on the event only if the guardian ticks "Keep the original". A repeat found in the source is offered, never set, and only within §5's subset.
- **Duplicates.** A draft that matches an existing event the guardian can see (the same day, an overlapping time and a similar title) says so. The guardian then chooses to update that event or keep both. When the draft gives no end, the saved event's end moves with the start, so the event keeps its length, and the form shows it.

## 13. Community calendars (decided 2026-11-26, owner; roadmap C2 to follow, C3 to post)

A community is a group such as a local home-education group, a club or a co-op that shares public events. Fathom does not build or query a central database of events. A family follows communities, and each community publishes its own events to relays it chooses.

- **Format.** Community events are standard public Nostr calendar events (NIP-52: date and time events, and calendars that group them). Other Nostr calendar apps can read and write the same events. Community events are kept apart from the family's private, encrypted calendar facts (§9), and the two never mix in storage.
- **Following (C2).** A family follows a community by a link or QR code, which names the calendar, its organisers and its relays. A family may follow up to 20 calendars in all, public and private (§15). Followed events show as a read-only layer on the calendar views, marked with the community's name, and each community's layer can be switched on or off. Following a public calendar reads public events only, and sends nothing about the family. A private follow (§15) reads encrypted events the same way. The relays named in the link are contacted only while the layer is on, or while the follow is shared with children (below), when Calendar opens, on Refresh, and with a 15-minute maximum age (14 §10).
- **Copy to family.** One tap copies a community event into the family's private calendar, as a draft with an audience and reminders (§12's check applies). One tap can also copy for chosen children ("Sharing a followed calendar with chosen children", below). The copy then has its own life. A later change to the community event is shown as "the community changed this event", and the guardian can take the change or leave it.
- **Trust.** In C2, only events signed by the community's named organisers are shown. An open group where anyone can post comes later, and only with moderation (17 P5).
- **Posting (C3).** An adult can post an event to a community they organise or are allowed to post to. It is signed with their own identity through their signer. Informal sharing with people outside the family does not need it: that is private (§15). This is the first public thing Fathom ever writes, so:
  - a child never posts;
  - a full-screen step says the event is public, permanent on relays that keep it, and visible to anyone;
  - the event names no child and carries no child's photo;
  - a post can be withdrawn with a deletion request, and the screen says that relays may ignore it.

  C3 waits for a ruling on public posting and child safety (17 P5).
- **Why this shape.** It keeps the position (14 §10): the publisher runs nothing, and the communities choose their own relays. A family can follow its school, its clubs and its home-ed group without any of them knowing who follows.

### Sharing a followed calendar with chosen children (decided 2026-12-09, owner: option A)

A guardian who follows a calendar can share it with chosen children. Their device copies the calendar's events into the family calendar under an audience of those children, so the children see ordinary family events. Children's devices never contact the community's relays. It works for public follows, and for private follows (§15) once those are built.

**Setting it up**
- **Where.** On a follow, in Settings > Community calendars: "Share with children…". It needs a guardian who may create events (§11).
- **Children.** Checkboxes, with guardians always included. The audience comes from `beginCalendarAudience` under the existing rules (§11): a new audience needs the managing guardian, and the guardian is told so in words.
- **Mode.** The default is "Let me check each event first". The other mode is "Add every event automatically". Choosing automatic on a **public** follow warns: "Anything the organiser writes will appear in <children>'s calendars without you seeing it first."
- **Optional.** The copies may go into one of the guardian's named calendars (§14). The default is the family calendar.
- **Where the rule is stored.** In the follow: device-local, and not secret. The screen says: "Set up on this device. Copies reach the children from here."

**Copies are never duplicated**
- **A source key.** Every copy, manual or automatic, gets an optional `source` field on `cal.event` (§4). It is the first 32 hex of SHA-256(`"fathom-source:" || follow address || "|" || source address`).
  - The follow address is `31924:<publisher>:<identifier>` for a public follow, or `pcal:<pub>` for a private one.
  - The source address is the NIP-52 address for a public event, or the entry `d` (06 §10) for a private one.
  - The key is opaque and carries nothing about the family.
- **The copy's item id** is deterministic: the first 32 hex of SHA-256(`"fathom-copy:" || vault owner || source key`).
- **Before copying, any device checks the family events it can read.**
  - A live event with the same `source` exists in another guardian's vault: the device skips it, and the follow shows "Already shared with <children> by <guardian>".
  - An item with this id exists in its own vault: the device adopts that item as its CopyLink (the device-local record that ties a copy to its source) and doesn't create it again.
  - Known limit: two devices that create before syncing make identical creates, which is harmless. A create that races a guardian's edit can overwrite the edit (06 §3, a later `create` replaces), which is rare.
- **Starting to share with existing manual copies.** Any existing manual CopyLink for the follow is adopted, not copied again.
- **Link eviction.** Only links whose source has ended may be evicted. Each follow has at most 256 auto-copy links. At the cap, auto-copying stops, and the follow says "Too many events to share. Remove some copies or stop sharing."

**When copies happen**
- **Timing.** After every **complete** read of the follow, meaning at least one relay reached EOSE. A partial read changes nothing.
- **Reads.** Reads keep the timing above, with one change: a follow shared with children is read when Calendar opens **even if the guardian's own layer is off**. There is no background task, and nothing is read outside the Calendar screen. Known limit, shown on the share screen: "Children see new events after you next open Calendar."
- **Held edits.** While `shell.editsHeld`, auto-copies wait.

**What gets copied, and how copies are kept in step**
- **Which events.** Only events whose end, or a series' last occurrence, is in the future. An open-ended series counts as future.
- **A copy** is an ordinary `cal.event` in the guardian's vault: the share's audience, no reminders, the chosen named calendar and the `source` field. For a private source with a series, the series is copied with its `cal.override` facts. It is recorded with the CopyLink, plus `auto: true` and `copiedHash`.
- **`copiedHash`** = SHA-256 of canonical JSON of `summary, start, end, tz fields, rrule, location, description, status`, plus the overrides for private sources. It is computed from the fact **as read back after saving**, not from the draft.
- **Automatic mode.**
  - A source change: the copy is updated in place if it still equals `copiedHash`. If the guardian edited it, it is marked "changed" for review, as for any copy.
  - A changed date of a series that stayed behind in another audience when the copy was moved counts as absent (decided 2026-12-24): its readers aren't the copy's, and a change to it would be refused (05 §3). The copy gets a new `cal.override` under a further id, worked out from the one left behind, so each device makes the same one.
  - One event whose save is refused doesn't stop the run: the others are done, the run says that something was refused, and the next one tries that event again.
  - Source gone: the copy is tombstoned if it is unedited **and its end is still in the future**. Past copies are left alone, so the organiser's age-out (§15) never removes history. If the copy was edited, it is marked "no longer listed".
- **A guardian with two devices.** Copy links are kept on each device. When the copy already says what the organiser says, because the other device saw to it, this device brings its own link up to date and goes on treating the copy as unedited. Known limit: a device that did not read the version the other one applied can't tell that update from an edit by hand, so it leaves the copy alone until the other device next opens Calendar.
- **Check-first mode.**
  - New events, **and** changes to `summary`, `description`, `location`, `start` or `end` of shared events, wait in "Waiting for you".
  - A count shows on the Community calendars section and in the layer controls: "3 events from Park group to check".
  - Each waiting item offers Share with the children (or "Update the children's copy") and Skip.
  - Withdrawals stay automatic, under the same unedited and future rule.
  - Skipped source addresses are kept in the follow, with the content hash. They are offered again only if the content changes. Keep mine on a changed copy does the same. The version skipped or kept back is what later ones are compared with, so a return to an earlier version is offered too, unless the copy already says the same; once the copy is made or changed, that version takes its place. At most 512 skips are kept, the oldest dropped first.
- **Changing the chosen children.** Removing a reader is blocked (§11), and the screen says so. Adding children makes a new audience for future copies only.
- **Stop sharing with children.**
  - The choices are "Remove the copies of upcoming events" (the default: unedited copies with a future start only, and for a series only one with no past occurrence) or "Keep them".
  - Unfollowing a shared follow runs this choice first.

**Children.** Nothing new on a child's profile. Children see the copies as family events, when the audience includes them and the key has arrived (§3). A child-facing "from <community>" marker is not in v1 (17 P9).

**Copies and link-shared calendars** (decided 2026-12-10, during the build)
- An event that carries `source` is never published in a link-shared calendar (§15). The family sees it in that calendar; its readers do not. The Share screen says "<N> events copied from other calendars won't be shared" when N > 0, and the editor shows "Copied from another calendar: not shared by link".
- Copies count towards none of the caps and are exempt from the children's-name check (§15), because they are not published.
- `source` is set in the same fact that creates the copy, so a copy is never published for even one round. The new half of a "this and following" split of a copy is also never published, and the children's planner never treats it as the copy.
- A stopped private follow (§15) withdraws no children's copies: a stolen calendar key could otherwise sign "stopped" and wipe them. The copies stay until a guardian removes them.

## 14. Named calendars (decided 2026-12-09, owner)

Besides the family calendar, a guardian or solo adult makes named calendars ("Park home-ed group", "Swimming"). Each event belongs to exactly one calendar; an event with none is in the family calendar. Each calendar is a layer on the Calendar screen that can be shown or hidden, beside the community layers (§13).

- **The fact `cal.calendar`** (06 §4), in the owner's vault. Fields: `name` (1–60 characters), `audience` (a tier id: the default audience for new events in it) and `shared` (`true` or absent; set only while the calendar is shared by link, §15).
- **Sealed under its own `audience` tier**, so only the people in that audience see the calendar's name. A guardians-only "Mediation" is never shown to a child. A device that can't read a calendar shows its events (any it can read) as Family.
- **Authority** (06 §4). Create: a guardian-bound device of the vault owner. Edit and tombstone: a guardian's device (`calendarGuardian`). A child's vault holds none, and one signed by a child's device is dropped (§6).
  - `shared` may be set or cleared only by an owner device, in the same batch as the `cal.share` change (§15).
  - A tombstone is refused while `shared` is set (stop sharing first) or while live events name the calendar.
- **The `calendar` field on `cal.event`** (§4) is optional: the item id of a `cal.calendar` in the same vault.
  - If it is absent, unknown, unreadable or tombstoned, the event shows as Family. That is not an error, so it needs no format bump (06 §3).
  - Moving an event between calendars is an edit of the field.
  - An audience change keeps the field.
- **Limits.** At most 32 named calendars per vault. An event goes only in a calendar of its own vault. When a guardian edits another guardian's event, the Calendar select lists the **event owner's** calendars.
- Layer changes on the same device and profile are saved in tap order. A hidden layer also hides any warning that names one of its long series on the calendar screen. Reopening Calendar waits for queued layer changes. If the choices cannot be loaded, named events stay hidden and Export is unavailable until a retry succeeds. If the current view contains events from a hidden calendar, a note by Export explains that those events will be included.
- **Layers.** Shown or hidden is device-local per profile, with shown as the default. Hiding is a view only: reminders, export and the duplicate check (§12) still see the events.
- **Row label.** The row carries the calendar's name, as community rows carry the community's name.
- **Editor.**
  - The form gains "Calendar": a select of Family, then the calendars by name.
  - A new event always starts in Family, never in the last-used calendar.
  - Choosing a calendar sets the audience to its default. If that audience isn't ready for this guardian, the existing `askManager` words apply (§11).
  - When the chosen calendar has `shared` set, the form shows: "This calendar is shared by link outside the family." It also runs the name check (§15, "Children's names") on save. This runs on every guardian's device.
- **Who.** Anyone who may create events (§11) may create, rename or delete calendars in their own vault. Children cannot.
- **Settings > Calendars** (15 §5): New calendar; rename; change the default audience (its name then goes to somebody new, so that asks as an event does, §3); delete (only when empty and not shared); Share (§15).

## 15. Private shared calendars (decided 2026-12-09, owner)

**Owner ruling.** Informal sharing is private. The events are encrypted, the key is in the link, only the organiser writes, a new link revokes, and only Fathom can read it. Public NIP-52 posting (C3, §13) comes later.

A named calendar (§14) can be shared by link with people outside the family. It needs sync on (mode 2). The wire formats, the seal and the size caps are in 06 §10.

### Keys and the `cal.share` fact

Sharing a calendar creates a **calendar key**, a fresh secp256k1 key pair. It is used only to sign this share's events; it is never the organiser's identity or device key. It also creates a **read key**: 32 random bytes for epoch `n = 1`.

The fact **`cal.share`** (06 §4) is in the owner's `private` tier and is refused in a child's vault. Owner devices only may create, edit and tombstone it. Its fields are exact (06 §4, key material): the `calendar` item id, the calendar secret key `sk`, the read keys by epoch `keys`, the current epoch `n`, one to three `relays`, a `state` of `on`, `paused`, `stopped` or `compromised`, and the `publisher` device. The `d` key (06 §10) is derived from `sk` and never stored.

**Re-sharing** after Stop or a compromise creates a **new** `cal.share` item with a new calendar key. The old item is tombstoned, which clears its keys from the folded state.

### Relays

- Share needs sync on (mode 2). In mode 1, Share is disabled with: "Sharing needs sync with relays. Turn on sync in Settings, Storage."
- The Share screen lists the family record's relays, with the first three ticked. The guardian may untick some, keeping at least one. For any relay that isn't on the suggested public list: "People with the link will connect to <host>."
- If every chosen relay refuses (`auth-required`, `blocked` or `restricted`): "Your family's relays won't carry the shared calendar."
- If a share relay leaves `storage.relays`, or the family leaves mode 2, the publisher sets `state: paused` and the Share screen says: "Sharing is paused because your sync settings changed. Make a new link to carry on." A paused share contacts nothing.
- The Share screen shows "Last sent <time>", or the last failure in words.
- It also shows one line for each relay that refuses live entries of the current link: the relay's host and a count. The lines show while the share is on or paused, and not once it is stopped. A refused version is not sent to that relay again. A line clears when the entry is changed or withdrawn, or a new link is made. Between saving a new code and the next publish round, no count is shown.

### Publishing

- **A third fixed publication role, "calendar"** (05 §6, "Calendar publication"): its own unauthenticated socket, and an allowlist of kinds 30871, 30872 and 5, signed only by the `sk` of a `cal.share` this profile holds and sent only to that share's relays. The device socket is **never** used for these events, so relays don't learn that the calendar key belongs to a family device. Known limit: IP and timing correlation with the family's own traffic remains, as for the identity role.
- **One publishing device.** Only the device named in `cal.share.publisher` publishes, makes new links, stops and re-shares.
  - Other organiser devices show "Shared updates are sent from <device label>." They offer "Send from this device instead", which edits `publisher`.
  - On becoming the publisher, and on each open, the publisher **reads back** the share's meta and entries over the calendar socket, with the reader's filters (see "Following a private calendar"). That seeds `created_at` per `d` and the highest `n`. It refuses to publish under an `n` lower than any it reads back, and shows: "This device is behind. Wait for sync, then try again."
  - Known limit: a takeover before sync arrives.
- **The scheduler task `private-calendar-publish`.**
  - Triggers: `open`, `change`, `tick`. It runs only on the publisher device and only for `state: on`.
  - It diffs and **enqueues** only, and never waits on the network inside a round.
  - The diff: the calendar's current folded events in the local store, against the device-local publisher record. The record lives in sealed profile meta, `pcal-pub:<share item>`, and maps `d` to the plaintext hash, `rev` and `created_at`.
  - Then it publishes, in order: new and changed entries; the meta, whenever `live` or the title changes; and for withdrawn entries, the meta without them first, then a kind 5 (06 §10).
- **Age-out.** The publisher withdraws entries whose end, or last occurrence, is more than 30 days past. They leave `live` and stop counting toward the caps.
- **A co-guardian's edits** to events in a shared calendar are published when the publisher device next runs. Known limit, said on the Share screen: "Changes reach people with the link when <device label> next opens Fathom."
- **Size caps** (06 §10) refuse with words in the editor: "This event is too long to share. Shorten the description." for an oversize event, and "This shared calendar is full. Remove some events first." for the 257th live entry.

### The link

- One form: the text `fathom-calendar:` followed by base64url of JSON (06 §10). The title is **not** in the link, so a chat preview can't show it. The title comes from the meta.
- It is shown on the Share screen as a copyable code and a QR. The screen is not FLAG_SECURE: screenshots are a legitimate way to share.
- There is no URL form in v1. The follow screen finds the code in any pasted or scanned text. On Android it is paste or scan only, with no deep link.
- Share screen text: "Anyone with this code can see the events in <name>. Share it only with people you'd tell in person. The events are encrypted on the relays: only people with the code can read them."

### Revocation, stop, and a lost device

- **New link (epoch n+1).** It creates the n+1 read key, keeps the old keys, and re-publishes every live entry and the meta under n+1 at the same addresses.
  - Confirmation text: "People with the old code keep what they've already seen, but won't get anything new. They can still tell that the calendar changes."
  - The second sentence is there because `d` is stable: edit times and counts remain visible to old holders.
- **Stop sharing.**
  - The meta is re-published with `stopped: true`, keeping its `live` list empty. It is never deleted: it's the terminal marker.
  - Then a kind 5 for every entry address. Then `state: stopped`, and `shared` is cleared on `cal.calendar`.
  - Organiser text: "Fathom has asked the relays to delete the shared copies. People who already saw the events may still have them."
- **A lost organiser device.** Removing a device (04 §6) that could read a `cal.share` sets it to `state: compromised`. Fathom prompts "Your shared calendars need new codes".
  - On confirm, the publisher publishes a `stopped` meta with the old key, then re-shares under a new calendar key, as a new item.
  - Followers must follow again, and the prompt says so.
  - Readers treat `stopped` as **sticky**, because a thief who holds the old `sk` can sign a newer meta.

### Children's names

- **When the check runs:**
  - at Share, on the calendar's name and on every live entry, listing all matches;
  - on rename of a shared calendar;
  - on every save into a shared calendar, or move into one, from any guardian's device.
- **What it checks:** the summary, location, description and override text, against the family record's children's `name`s. The matching is the same as C3's (casefolded, whole word).
- **What it does:** a match **warns**: "Anyone the code is passed to can see this, and it names Sam." The choices are Save anyway and Edit.
- It warns rather than blocks because the readers are chosen by the organiser. The code is still a bearer secret, and the warning says so.

### Following a private calendar

- **Who.** Adults and guardians only. A child's profile follows nothing.
- **Storage.**
  - The follow sits in `communities:{profile}` with `type: 'private'`. Existing follows parse as `type: 'public'`, and one reader handles both.
  - Fields: `pub`, `relays`, `title` (from the meta) and `n`. The read key lives in sealed profile meta `pcal-follow:<follow id>`, with one key per epoch held.
  - The 20-follow limit (§13) is shared with public follows.
  - Following a code whose `pub` is already followed updates the key and `n` when the new `n` is higher, and ignores a lower one. Copies and the cache are kept.
  - A profile re-key re-seals the key. Unfollow and profile removal delete it.
  - Nothing here is synced, sent or exported.
- **Reading.** The same worker, contact rules and timing as a public follow (§13): only while the layer is on, or the follow is shared with children; on Calendar open; on Refresh; with a 15-minute maximum age. It reads in two requests:
  1. `["REQ",s,{kinds:[30872],authors:[pub],limit:4}]`. It takes the newest valid meta: highest `n` first, then the newest `created_at`, then NIP-01's lower id.
  2. `["REQ",s,{kinds:[30871],authors:[pub],"#d":[<live>],limit:512}]`. Then CLOSE. AUTH is never answered.

  Signatures are checked against `pub`, and entries are opened in the page with the held key for their `n`.
- **What the reader shows.**
  - Entries not in `live` are gone. Entries that can't be opened are counted and hidden.
  - A meta with an `n` above the held one: "This calendar's code has changed. Ask the organiser for the new code."
  - A meta that is ever seen `stopped` makes "The organiser stopped sharing this calendar" sticky.
- **Change detection** compares the hash of the decrypted plaintext (without `rev`), never the event id. So a new link or a re-publish doesn't mark copies "changed".
- **Cache.** Signed ciphertext events, verified and opened on load, at most 2 MiB plus the meta per private follow.
- **The layer, event page and copy** work as for a public follow (§13), with "<title> changed this event" on a changed copy.

### Position and logs

- Nothing is hosted, suggested or discovered. Entries go to relays the family chose, and readers contact only the relays the code names.
- The project's position record (an unreviewed draft, kept out of this repository) gets a "Changes checked" row. The solicitor's list gains: "an adult can share an encrypted calendar by code with people outside the family." (17 §6)
- 14 §10 and `WhereDataGoes` say:
  - for the organiser, in mode 2: "Events in a shared calendar are sent, encrypted, to your family's relays for people with the code";
  - for the reader: "Fathom contacts the relays a shared calendar's code names, while that calendar is shown."
- No title, plaintext, code, key or `d`-to-item mapping goes into logs, diagnostics or join reports.
- The relay re-probe (17 P2) adds: relays accept kinds 30871 and 30872, honour kind 5 with an `a` tag, and accept `limit:512`.
