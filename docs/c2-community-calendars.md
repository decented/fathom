# Community calendars, read-only (C2)

An adult or guardian can follow a public community calendar (a club, a school, a home-education group) and see its events beside the family's, as a separate layer on Calendar. A guardian can copy one event into the family calendar. Fathom only reads. Posting to a community (C3) is not built. The spec is `spec/09-calendar.md` section 13 and `spec/14-platform-and-stack.md` section 10; this page says what the code does and how that was checked.

## What it contacts, and when

The only new contact is the relays a followed calendar's link names: at most three for each calendar. They are chosen by whoever pastes or scans the link. The project names no relay for this, and no relay address is in the code, the messages or the page's content security policy.

A relay is contacted only while that calendar's layer is on or it is shared with children (`docs/cal-share-with-children.md`), and only:

- when the calendar is followed (Follow switches the layer on and reads it once);
- once when the Calendar screen opens, for each layer that is on, and each calendar shared with children whether or not its layer is on, whose last read is more than 15 minutes old (or that has never been read);
- when the person chooses Refresh community calendars.

When a read from Refresh fails, the Calendar screen says so in a polite status line for each calendar that could not be read ("{title} could not be updated just now."), as well as the layer's own "Last updated" line.

Nothing is kept open, nothing is read in the background, and nothing is read for a layer that is off and not shared with children. Leaving the Calendar screen, or switching a layer off, ends the read at once. Switching a layer on reads nothing; it shows what the device kept. A pasted or scanned link is only read as text: what it says (organiser key, calendar name, relays) is shown with nothing contacted. A child's profile follows nothing, shows no layer, has no Settings section for it, and never opens the connection.

The read runs in the sync Worker's own policy (`connect-src https: wss:`), in a branch of the same entry file as the page reader (`fathom-community`), so the page's policy is unchanged. The page sends the worker exactly three things: the link's relays, its organiser key and its calendar name. The worker opens one WebSocket to each relay, never answers a sign-in (AUTH) challenge, and sends only:

- `["REQ", sub, {kinds: [31924], authors: [organiser], "#d": [calendar name], limit: 4}]`, then
- once, after the calendar list arrives, `["REQ", sub, {kinds: [31922, 31923], authors: [organiser], "#d": [up to 256 listed event names], limit: 512}]`,
- and `["CLOSE", sub]` after each.

It stops at the first end of stored events, after 15 seconds in all, at 512 KiB for a frame, or at 4 MiB and 1,024 events for a relay. The page checks every signature and every rule again (`src/lib/core/calendar/community.ts`); a relay's answer is never trusted as it arrives.

## What a relay can see

The device's internet address, that the request came from the app's own origin, and which calendar was asked for (the organiser's key, the calendar's name and the names of its listed events). Nothing about the family, the person, the device or the profile is sent.

## What is kept, and where

On this device only, in two device settings for each profile:

- `communities:{profile}`: the follows and the links from copied family events to their source. Carried to a new profile id when a profile is re-keyed; deleted with the profile and with the device's removal.
- `community-cache:{profile}`: the last good signed events of each followed calendar (256 events and 256 KiB at most for each; the newest are kept), so the layer and a change notice work offline. Not carried by a re-key (it can be fetched again).

None of it is synced, sent, or part of an export. The cached events are verified again whenever they are loaded, newest first and only as far as the view needs (the newest valid list, then the newest valid event of each listed member); a signature that has passed once in a session is not checked again. The worker verifies each event before it counts it, so a forged copy of a real event's id cannot keep the real one out.

A finished read is merged with what the device holds, never swapped for it: events are united by id and the newest of each address wins (`created_at`, then NIP-01's lower id), so a relay that lags and answers with an older list or event changes nothing. Duplicates and superseded versions are dropped before the cap is counted, and the newest valid list is always kept, however large. An event is gone only when the newest valid list no longer names it. A re-key carries each follow with its last-read time cleared, because the cache does not come with it, so the first opening of Calendar reads it.

## Limits

| What | Limit |
|---|---|
| Calendars followed on a device (each profile) | 20 |
| Relays for a calendar | 3 (`wss:` only, no credentials or fragment) |
| Listed events kept for a calendar | 256 |
| Copy links | 1,024 (beyond that only a link whose source has ended is evicted; copies Fathom makes for children: 256 per follow) |
| Read deadline | 15 seconds in the worker, 20 seconds in the page |
| Age before a layer that is on, or a calendar shared with children, reads again when Calendar opens | 15 minutes |

## Decisions

- **Link.** A Nostr address (naddr) for a calendar (kind 31924), found anywhere in pasted text; `nostr:` and bare forms work. No relay in the link, or another kind, is refused in words.
- **One organiser.** In C2 a calendar's events are the ones its own publisher signed. Events its list names that another key signed are not shown, and Calendar says how many were left out. More organisers wait for the moderation ruling.
- **A separate layer.** Community rows are never part of the family calendar view, so reminders, export and the duplicate check never see them. Each row says which community it is from in words.
- **Plain text.** A community event's title, place and description are shown as text, never as markup.
- **Times.** All-day events: NIP-52's end date is exclusive, so the last day shown and copied is the day before it. Timed events are shown in the viewer's zone; a copy keeps the community's own zone for the review.
- **Copy.** A community event's page offers the copy to an adult or guardian whose edits are not held. The capture review it opens decides whether this person may create an event (the rule New event uses): a guardian who may not is told so in words there. The rule is not read on the event's own page, because a page of its own that named that module would split it from its neighbours in the first download. Copying opens the existing capture review, so nothing is saved until it is, the duplicate check applies, there is no "Keep the original" (the source is public), and no event text goes in the address. The copy remembers its source on this device (`copies` in the setting above), and the saved event carries the opaque `source` field (`docs/cal-share-with-children.md`), so sharing the follow later finds it. On the copy, from the cache and with no network, "The community changed this event." offers Review the change (the capture review against the existing event, when the person can edit it and it does not repeat) and Keep mine; "The community no longer lists this event." offers Keep mine, which keeps the link and hides the notice (it shows "changed" again if the event is listed again with a new version).
- **Wording.** `WhereDataGoes` names the relays of each followed calendar in every mode (for a family: "only while a calendar's switch is on or it is shared with children"; a solo adult has no children to share with and the sentence is unchanged), and the mode 1 sentence about what stays on the device says "and the community calendar requests described below" for a profile that follows any. A child's profile shows none of it.
- **Camera.** The scan uses the device set-up camera and decoder with the caller's own parser; the set-up scan's behaviour is unchanged.

## Assumptions

- NIP-52's end is exclusive for both date and time events, and `start_tzid` and `end_tzid` are IANA names (read from the NIP's text; no copy of it is in the dependencies).
- A relay that ignores a request for stored events, or never answers, ends the read at the deadline and leaves the layer as it was.

## Evidence

Local tests and a fixture relay on this machine only. Nothing here was run on a phone, against a real relay, or on a desktop or Android device.

- Unit tests: `src/lib/core/calendar/community*.test.ts`, `src/lib/app/communities.test.ts`, `src/lib/platform/browser/community-relay-worker*.test.ts` (including the page reader driving the real worker against a local fake relay), `src/lib/ui/calendar/community/*.test.ts`, `src/lib/ui/settings/sections.test.ts`, and the per-mode wording in `src/lib/ui/settings/wording-per-mode.test.ts` (each screen, each mode, with a followed calendar, solo and guardian, and a child's profile).
- Browser checks (`test/e2e/calendar-community.spec.ts`): follow by a pasted link, the layer with the community's name on each row, the left-out count, the switch off with no further contact, the event page as plain text, copy to the family calendar, Already copied, a changed event found by Refresh and reviewed, a second change answered with Keep mine, an event dropped from the list, a child's profile (no layer, no Settings section, no connection), a link scanned with the camera, and refused links. The contact test (`test/e2e/contacts.spec.ts`): no contact before following or while the layer is off; one host beyond the declared set while it is on; no AUTH answer; only requests for kinds 31922, 31923 and 31924 with authors, `#d` and limit.
- Initial JavaScript, gzipped, after this work: desktop 248,978 bytes, web 243,738, Android 243,993 (budget 250,000; before this work the desktop build was 248,659). New code is loaded when its screen opens. The two new routes cost the app entry about 350 bytes. A first attempt that named the audience rule on the event's own page split that module out of the first download and cost about 1,400 bytes; hence the copy decision above, and `core/calendar/community*.ts` import the calendar barrel for the same reason.
