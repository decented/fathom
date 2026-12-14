# 07 — Captain's Log

The log is the record half of Fathom. Each person has **one stream** of entries. An entry can hold text, photos, video and audio, and links to the projects it was about. The log knows the person's projects, open to-dos and today's calendar, so it can ask about them.

"Captain's Log" is the `captain` style's name for it; the stored data calls it the log and its items entries (13 §4).

## 1. Principles

- **The person's own words are kept verbatim.** Nothing the person typed or said is replaced by a paraphrase. A summary, when there is one, sits beside the words, never instead of them.
- **No dead ends.** Every step has Skip, Finish and Cancel. Every network step has a timeout and a fallback (AI → question tree; transcription → audio only).
- **Nothing starts on its own.** No auto-start, no countdown, no timer.
- **Never grade.** Fathom doesn't praise, score or evaluate an entry. It is curious, not judging.
- **Evidence, not surveillance.** The log is the person's record. Guardians read a child's entries (00, Visibility); that is all.

## 2. Making an entry

From the log screen, a person picks one of:

| Mode | What happens |
|---|---|
| **Write** | A blank entry: type, add photos, record audio or video. No questions. The quick lane. |
| **Guided** | A session of questions, one at a time, from the question tree (11), or from the AI when the person has a connection and AI is on (12). The answers become the entry. |
| **Voice** | Shortcut for Guided or Write with the microphone open (decided here: opens Write with audio recording started; Guided sessions can also take voice answers). |

- Any entry can be dated in the past ("this was about Tuesday"): `date` defaults to today and can be set to any earlier date. The save time is recorded separately by the facts themselves (03).
- **Guided sessions** show one prompt at a time, earlier turns above it read-only, the input always focused. Every prompt has **Skip** (moves on within the session), plus **Finish** (go to the done screen with what there is) and **Cancel** (discard, with a confirm if anything was written).
- **Writing for a child** (decided here, carried over): in a child's profile on a guardian's phone or a shared tablet (added by a guardian, 02 §3, so the entry is signed by the child's device key there), a "Writing for {name}" toggle switches prompts from "you" to the child's name, for children who can't type yet. The entry is still the child's.
- An AI session that fails mid-way hands over to the question tree at the same point, with a short notice. Nothing is lost.

**From the day.** A new entry dated today shows what was done today and what else was planned, when there is anything, with "Start with this" to put it into the text (08 §8). The entry stays as the person leaves it.

## 3. The done screen

Every mode ends on the done screen before saving:
- The entry as it will be saved: date, the person's text or answers, media, and (AI sessions only) the AI's title and summary.
- **Project links**: the person's active projects as chips; suggested ones (from the tree or AI) are marked "suggested" but **not selected**. "New project" adds one inline.
- **Ticked to-dos**: to-dos ticked during the session, each with an untick control (08 §5).
- **Save**, **Edit** (back to editing text and media), **Discard**.

Saving writes the entry fact (and any tick facts) locally at once (05). It never waits for the network or the signer.

## 4. Entry fields

`entry` fact (06):

| Field | Notes |
|---|---|
| `entry_id` | Random id; stable across edits |
| `date` | Wall date the entry is about (`YYYY-MM-DD`) |
| `mode` | `write`, `guided_tree` or `guided_ai` |
| `text` | What the person wrote in Write mode (plain text with line breaks; no rich text in v1) |
| `turns` | Guided only: ordered `{ from: "fathom" \| "ai" \| "person", text, node? }`. Fathom/AI turns keep the exact question shown. Skipped prompts are kept as turns with empty person text, so the record shows what was asked. |
| `title` | Optional, ≤ 80 characters; the person's own, or the AI's suggestion, which the person may edit |
| `summary` | Optional; AI sessions only, shown beside the turns |
| `media` | List of media references (§5) |
| `project_ids` | 0..n of the owner's projects |
| `event_ids` | Calendar events the session asked about (11), for display only |

The entry's owner is the person whose device key signed it (03). There is no "who's logging" picker; on a shared device, the active profile is the author (15).

## 5. Media

| Type | Capture | Limits (decided here) | Processing before encryption |
|---|---|---|---|
| Photo | Camera or picker; drag and drop on desktop | 10 per entry; 20 MB per original | JPEG/PNG/HEIC/WebP accepted; resized to 2048 px on the long edge, JPEG quality 85; EXIF (including location) removed. GIF kept up to 10 MB, but a picked GIF keeps only the `NETSCAPE2.0` application extension, which carries looping: comments, other application extensions, unknown extension labels and bytes after the trailer are removed. A GIF with no trailer is kept, with one added, when its blocks end cleanly and it holds at least one frame; a malformed GIF is refused (decided 2026-11-10, review round). A larger GIF (up to 20 MB) becomes a JPEG of its first frame. A photo smaller than 2048 px is re-encoded at its own size, never enlarged (decided here). |
| Audio | Record in app, or pick a file | 15 minutes per clip; 50 MB | A recording made in the app is kept as recorded (`audio/webm;codecs=opus` or `audio/mp4`; `audio/wav`, mono 16-bit PCM at 16 kHz, on a desktop webview whose recorder writes nothing, 14 §5). A picked M4A/MP4 audio file has its location removed in place, by the same stripper the video path uses, so playback is unchanged (decided 2026-11-10, review round); duration recorded |
| Video | Record in app, or pick a file | 3 minutes per clip; 200 MB | Kept as recorded (no transcoding in v1), except that a picked MP4 or MOV has its location metadata removed (the `©xyz` and location keys in `udta`/`meta`, and XMP location), without re-encoding (decided here); a poster frame is taken on the device and stored as a second, small image blob (480 px on the long edge, JPEG quality 70, decided here) |

Sizes are in binary megabytes (1 MB = 1,048,576 bytes), and the limits apply to the original file before encryption (decided here).

- Each media reference records: `media_id`, `type`, `mime`, `size`, `sha256` of the ciphertext (the blob address), the per-file key (04 §7; the IV travels inside the encrypted blob), and as applicable `width`, `height`, `duration_s`, `poster` (a nested reference) and `transcript`.
- Media is encrypted on the device with its own key and, in modes 2 and 3, uploaded as ciphertext to the family's media servers (05 §1). The key travels only inside the encrypted entry.
- **Audio is always kept as a file.** If the person's connection has speech-to-text (12 §8), Fathom transcribes the clip after saving and adds the `transcript` with an edit fact; the person can correct it. Without one, the clip is audio only.
- Display: one photo full width; two side by side; three as one large and two small; four or more as a 2×2 grid with "+N". A full-screen viewer with swipe. Audio and video play inline from the decrypted local copy.
- On a recording screen, the device is kept awake and there is an explicit "I'm done" button; silence detection is never the only way to stop.

## 6. Editing and deleting

- The owner may edit their entries at any time. An edit is a new fact (06); the timeline shows revisions as revisions (10).
- Guardians may read a child's entries but not edit them (decided here: a guardian's words never appear as the child's).
- **Delete**: an adult may delete their own entries. A child's entries may be deleted **only by a guardian** (carried over from the old app; it protects the child's record from a bad day). Deletion is real removal (05 §7).
- Shared-with-me entries (an adult's entries on a shared project) are read-only to others.
- **An edit writes only what the person changed** (decided 2026-11-10, review round; as built after an independent review in November 2026): the form remembers the values it opened with, and a save writes only the fields that differ from them, so a field changed on another device meanwhile is kept. List fields (media, project links, a guided entry's turns) are still written whole when changed. The entry's tier follows the project links it will have after the save: the form's if the person changed them, otherwise the stored ones. Projects and to-dos follow the same rule (08).
- **Saving an entry that was deleted elsewhere** (decided 2026-11-10, review round; as built after an independent review in November 2026) is refused with a message; the words stay in the open editor, and the stored draft goes with the erasure (§7).
- A guided answer is edited as one piece of text, whatever its length (decided 2026-11-10, review round; as built after an independent review in November 2026).
- An edit that moves an adult's entry between their private and family tiers (by linking it to, or unlinking it from, a shared project) is a re-issue `create` in the new tier plus a `purge` of the old events, as for a project move (08 §4; decided here).

## 7. Drafts

- An entry in progress is saved as a local draft every few seconds and when the app is backgrounded (decided here: drafts are device-local, encrypted at rest like everything else, and never synced).
- Only the writer’s own log offers unfinished drafts. A guardian viewing a child’s log or the Family log sees no draft previews. On next opening their log, an unfinished draft offers **Resume** or **Discard**. Nothing resumes automatically. Discard from the list asks for confirmation with Cancel focused. A failed list read or discard is reported on the page. Discard removes the text and its local attachment rows in one transaction. A failed discard leaves the saved draft intact for retry or recovery.
- Choosing Edit on an entry with unfinished changes offers the saved draft. A fresh editor cannot replace that draft without a separate discard.
- Listing drafts and checking for erasures load only the encrypted main rows. Resuming a draft loads its own rows in one snapshot. Discard locates related rows by key without loading attachment bytes.
- The list waits for queued draft writes. A read that finishes after lock returns no draft data and cannot delete valid drafts just because the key was cleared. Replacing an editor cancels its pending timer. Erasure also checks open edits before the first keystroke, even when no draft has been written. A later change cannot put that edit back in local drafts.
- **Format** (decided here): AES-256-GCM under the profile's `drafts` key, with a fresh 12-byte nonce on every write. The text row's AAD is the draft id, which is the entry's id. Each media blob is its own row `<draft id>.<sha256>`, whose AAD is that row id. So a text edit never re-seals a video, and no row opens under another id.
- **When drafts are written:** 3 seconds after the last change, when the page is hidden, and when the session closes or locks. Only the profile's writer tab writes drafts. A read-only tab neither writes nor offers Resume.
- When a draft write fails, the open editor warns the person and offers a retry. A final write on navigation or lock retries an interrupted storage operation once, reusing only sealed data. A continuing storage failure can still prevent the draft from being kept. One editor failing to prepare its draft cannot delay clearing the key at lock.
- **When drafts go:** a draft is deleted when its entry or a blob it cites is erased. This happens while the app runs and again when the profile opens, checked against the deletion barrier, so erasures made at open or lost to a crash still remove the draft. An edit draft compares against the stored entry, never against itself. An edit draft also records the values its form opened with (decided 2026-11-10, review round; as built after an independent review in November 2026), so a resumed edit writes only what the person changed (§6); a draft saved before this takes the stored entry at resume as its opening values.

## 8. The log screen

- One stream, newest first, grouped by date. Today and Yesterday follow the local clock while the list stays open.
- Each entry shows date, title (or the first line), media thumbnails, project chips and, for guardians, a "worth a look" marker when an `entry.concern` fact exists for it (12 §6). The concern is not part of the entry: it lives in the child's guardians-only tier.
- Search over the decrypted local copy (05): text, turns, titles, transcripts.
- Filters: by project, by mode, by "has media".
- A guardian switches between children's logs with the person switcher (15); a "Family" view shows all children's entries interleaved by date, each in the child's colour.
- Print: a printable view of the filtered list (10 covers the portfolio export).

## 9. Nudges

A person may set a daily log nudge (a local notification at a chosen time, 14). Off by default for adults. For a child, a guardian may set it; it's off until they do. The nudge's wording comes from the style (13). No streaks, no "you missed a day".

## 10. Not in v1

Review sessions, check-ins, importing a pasted AI chat, the structured "log a past activity" form with activity types, theme and skill tags, "mark as reviewed", reassigning an entry to another child, ticking a habit from the log (habits themselves are 08 §7).
