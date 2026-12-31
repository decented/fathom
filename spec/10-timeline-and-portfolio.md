# 10 — Proof-of-work timeline and portfolio

The timeline is a person's record of work over time. Because every fact is device-signed, batched by the person's identity and, where timestamping is on, anchored in time (03 §5), the timeline can be shown to someone outside the family as evidence that the work existed by a date and came from that person, without trusting Fathom or any server.

Style words: `voyage` (Captain's Log), `story` (Journal), `record` (Work log). Stored data says "timeline" (13 §4).

## 1. What the timeline shows

For one person, newest first, grouped by month:
- log entries, with **revisions shown as revisions** (an edited entry shows its current form, with "edited" and the earlier versions on tap);
- projects started, marked done or archived, dated by the carried times (06 §4) wherever a share or unshare has purged the originals (decided 2026-11-10, review round);
- to-dos ticked (with the entry that ticked them, when there is one);
- positions of deleted items, shown as "removed on {date}" (the batch chain keeps their ids, 05 §7). The date is the tombstone's signed time and the position is the tombstone's `l` (decided here). A done to-do's date is its tick's `at` when present, else its signed time. Entries fall into months by their own `date`; other items by their signed time; order within a month is by `l`.

Each item shows its confirmation state:

| State | Meaning |
|---|---|
| Not yet confirmed | Saved and signed by the device; not yet in a batch (03 §4) |
| Confirmed | In a valid batch signed by the person (or the named guardian) |
| Confirmed, timestamp pending | Its batch has a stored OpenTimestamps proof that commits to the batch id but names no Bitcoin block yet |
| Anchored in Bitcoin block {n} | Its batch has a stored proof that commits to the batch id and names Bitcoin block {n} |

The timeline gives the block number, not a date: a block's date is in its header, which the app does not hold offline. The state reports what the stored proof says; the app does not check it against Bitcoin (§5 does, when the viewer chooses). A proof counts only if it starts from exactly the batch id with SHA-256 as its file hash; any other is ignored. "Timestamp pending" needs a calendar promise in the proof; a proof with only an unknown notary's attestations is no timestamp and the item stays "Confirmed". A Bitcoin attestation counts only when what it commits to is 32 bytes.

Fathom itself writes a `timestamp` fact only once its proof names a Bitcoin block, so on the devices of a family that uses this build an item moves from Confirmed straight to Anchored in Bitcoin block {n}. Confirmed, timestamp pending appears for a proof written elsewhere (another client, a restore of older data) that holds only a calendar promise. Fathom writes none on a device where the person has timestamping turned off (03 §5).

At most 4 proofs are read for a batch, and one load replays at most 64 proofs that have not been read before, over the batches in view (the months the timeline shows), newest first. A proof already read costs nothing against the 64, so a load that reaches further down replays only what is new. The screen loads again when a snapshot arrives or the range or a filter changes, so the newest batches read "Anchored" first and older ones follow, and a batch not yet reached reads "Confirmed", never a wrong state.

Filters: by project, by item type, by date range. A guardian sees each child's timeline through the person switcher (15). An adult's family members see only what is shared with them (08 §4).

Earlier versions of a guided entry show their turns and summary, not their media (decided 2026-11-10, review round; as built after an independent review in November 2026).

No scores, no streaks, no counts presented as achievement. The timeline is evidence, not a leaderboard.

What an item holds and doesn't show (06 §3 "Left out") is in no evidence file (§4). The timeline row of an entry or a project opens its page, where that is read (06 §3 "Other wording on screen").

## 2. What the proof covers

**Proves**, for each disclosed item:
- **Existed by a date**: its salted hash is in a batch whose id is anchored in Bitcoin, so it can't have been made later. This holds once a proof is checked against Bitcoin. The online check of §5 compares it with one explorer's copy of the chain, which is not Bitcoin checked independently (17 P6). The timeline's "Anchored" label on its own is the proof's claim.
- **Continuity**: each device's batches form a numbered chain (03 §3); a missing batch shows as a gap, a substitute batch as a fork. Where batches fork, the chain follows the branch with the longest valid continuation (ties: lower event id), and every fork is reported. Withheld items still occupy their place.
- **Authorship**: the batch covering the item is signed by the person (or, on a shared device, by a guardian key), and a guardian signer carries the child's signed guardian link; in mode 3 the device's statement and co-sign add the device's own authorisation once the verifier checks them (§5; it does not yet).
- **Selective disclosure**: one item's text can be shown without revealing any other item (04 §2: each fact has its own key).

**Does not prove** that a human, rather than an AI, wrote it; that the person's real-world name is attached to the key; or anything about work never logged. Offline, it also does not prove:
- that a guardian link is still in force. A link is checked as signed by the child, not as current: one withdrawn later (a guardian who left the family) can't be detected from the file. Each version says which guardian's batch confirmed it;
- that every removal of a device is in the file. A holder can leave out a binding version that carries a removal, and an offline verifier can't tell;
- that the file holds every change to an item. A file can leave out an item's later changes or its removal, and an offline check can't tell, because batches hold salted hashes, not item ids. The text shown is the latest version the file contains.

The verify screen says so in plain words.

## 3. Portfolios

A portfolio is a saved selection from a person's timeline, for showing to someone: a grandparent, a local authority, an employer, a client.

`portfolio` fact (06): `title`, `date_from`, `date_to`, `items` (item ids, in chosen order), `notes` (per item and overall, optional), `include_media` (per item). A child's portfolio can be made by the child or a guardian; an adult's by the adult.

Items are entries, projects and to-dos that are done, one choice each; a removed position is not a choice. A project is dated by the day it started and is taken by a date range if any of its timeline dates is in it. The builder offers "Select everything in these dates" (the home-education case), a comment on each item and on the whole portfolio, and a switch per item for its photos, off by default; only photos go in, never audio or video. In the interface `notes` are called comments. The readable document shows items in the chosen order. The builder keeps every item already in a portfolio when it is edited, including one this device cannot offer or show (a to-do that is not ticked, an item not synced here yet): it appears as "can't be shown on this device" and leaves only when the person takes it out. The readable document leaves out an item this device cannot show (deleted, a to-do no longer done, not here yet, or unreadable) and says how many, without claiming the item no longer exists. The page says it is not proof: by itself it cannot show, in a way others can check, when anything was made or who made it. A portfolio is made by an adult for their own timeline, or for a child's by the child or a guardian, and the screen refuses to open otherwise.

**Outputs:**
1. **Readable document**: a printable page (title, person's display name, date range, then each item with date, title, text or answers, chosen photos, project names), printed or saved as PDF through the platform's print dialog. It carries no proof by itself; it is for people.
2. **Evidence bundle** (§4): the same selection as a verifiable file.

Saving an edit of a portfolio that was deleted on another device is refused with a message and the builder keeps what was typed, and the same holds for a project, a to-do or a habit (08), a to-do or habit keeping its form on the screen after its row has gone.

A home-education portfolio (an activity log by date plus work samples) is the readable document with all entries in a date range selected.

## 4. Evidence bundle

One file (decided here: JSON, extension `.fathom-proof`, ≤ 100 MB including media), built on the device. Format version 1 contains:

| Part | Always / chosen |
|---|---|
| The person's pubkey and the display name the person chose for the bundle | Always |
| The `device` facts' bindings for every device whose facts are included (with their mode-3 statements and co-signs, where they exist), and the family record's guardian links for any batch signed by a guardian | Always |
| **Every batch** (the signed 4461s, taken out of their `batch` facts) of those devices' chains, from 1 to the latest, and all their OpenTimestamps proofs (from `timestamp` facts) | Always: so gaps stay visible |
| The fact events (raw, signed, encrypted) of each chosen item's present tier (06 §3 "What an item shows"), including every revision there but those the item left out | Chosen per item |
| For each chosen item: its per-fact keys (disclosed) or nothing (withheld). A disclosed entry's text includes the file key and hash of every media file it names (07 §5) | Chosen per item ("show text" switch, default on) |
| Media blobs (the encrypted files) | Chosen per item (`include_media`); their keys travel with the shown text whatever this is set to |

Layout (decided in M7): a JSON object `{ format: "fathom-proof", version: 1, made, person, name, devices, links, timestamps, items }`. Each device is `{ device, binding, batches }`: every version of its `device` fact as `{ event, key }` (the signed 4460 and its per-fact key) and every signed 4461 of its chain held in its person's vault, forks included. `links` are the raw 4465s from the head family record for every guardian who signed a batch in the file. `timestamps` are `{ batch, ots }`. Each item is `{ item, type, facts, media? }`: every fact of the item's present tier that doesn't hold something the item left out as `{ event, key? }`, the key present only when its text is shown, and, when media is included, `{ sha256, key, data }` per blob (data base64). 100 MB is 100 × 1024 × 1024 bytes. A reader that meets a higher `version` says a newer Fathom made the file.

Rules:
- Export refuses a bundle with no batches (a child reading on their own phone, which has nothing to sign with, 01 §7, is told that what they write there can't go into an evidence file yet, not to try again later), and warns if any chosen item is not yet confirmed ("{n} items aren't confirmed yet; they'll show as unconfirmed", in the singular for one). An item counts as not yet confirmed when any of its versions is in no batch. A version written in another tier than the item's present one, dropped by a move, or holding anything the item left out (06 §3 "Left out") never goes in the file, and no warning counts it (decided 2026-12-24): it may hold words that the person has not shared, or has taken back. What was left out is told as the item's owner's own devices tell it, also when another adult makes the file. A deleted item has the versions it showed last, from its latest `create` on, and its deletion. A version written in private carries `on`, the id of the `create` it was written on (06 §3), which may be a dropped one: that id stays in the file, because a signed event can't be changed. It says that there was an earlier version, and no word of it. Export also refuses when nothing chosen is held, when the file would pass 100 MB (media is counted as it is added), and when a chosen version's key can't be derived on this device. Media a chosen entry names but the device does not hold is left out and counted in the summary. The export screen is `/timeline?proof`.
- Export includes only devices with at least one batch signed by an allowed signer (the person, or for a child a guardian with a link from the child in the head record), with their bindings. Facts of any other device are left out and counted ("{n} items have versions from a device with no confirmed batch. Those versions will be left out."), separately from the not-yet-confirmed warning. If that leaves an item without its create, the verifier shows its versions but not what it says now. Export also includes the batch chains of the devices that wrote the included bindings and removals (another device of the person's for a camera-bound device or a removal; for a child, a guardian's device), without those devices' own bindings, so a verifier can confirm them. When every chosen version is left out this way, export refuses as for no batches.
- Keys other than per-fact and per-file keys are never included: no tier keys, no roots, no device keys.
- Afterwards Fathom shows what went in: items, disclosed, withheld, media files.
- Sharing: the platform share sheet or a file save. A bundle is a file, never a hosted link.

Revealing bindings discloses which device keys belong to the person and the keys of the devices that added or removed them. A binding is an encrypted fact, so each version travels with its per-fact key; without it a verifier could not read which device it names or any removal. For a child, this includes the Fathom keys of the guardians who confirmed their work and of those guardians' devices, because a child's device is bound and removed by a guardian's device, whose chain must travel for the binding and removal to be confirmed. The export screen says this in one line: "The file shows which device keys belong to {name}, and the keys of the devices that added or removed them. For a child, that includes the Fathom keys of the guardians who confirmed their work and of those guardians' devices."

An entry's media references (07 §5) are inside its fact content and carry each file's key and hash, and the key commitment (04 §2) means the text can't be redacted. So showing an item's text also shows the keys to its media, even when the files are left out; the export screen says so in one line.

Every version of a chosen item is in the file, so what was taken out of the item since can be read in it, and a photo or recording that was taken out can be opened. The export screen says so before the file is made (decided 26 December 2026): at each chosen item that has an earlier version and has its text shown, naming photos and recordings only where one was taken out; at an item with its text withheld and its media included, where one was taken out, that those go in too; and once more, in a few words, above "Make the file". An item with one version says nothing.

## 5. Verify screen

A route in the app (`/verify`) that needs no sign-in. Reading a file uses no network; the one network contact is the person's own press of "Check online with {host}" (below). Anyone can open Fathom, pick a bundle and see:
- **Headline**: "This evidence file has problems" (listing them) when any check fails; otherwise "{n} of {m} items have a Bitcoin timestamp, not checked against Bitcoin", where n counts the items whose latest version's confirming batch has a counted proof naming a Bitcoin block. After the online check, when every block the items name was asked and matched: "{n} of {m} items have a Bitcoin timestamp matching {host}". There is no "checks out" headline, offline or online: the hash and the header come from the same explorer, so the online check compares the proof with that explorer's copy of the chain, not Bitcoin independently. The screen says "evidence file", not "record", which is a style word (13 §2): it opens with no profile and so has no style.
- **Integrity**: the person's key, the devices, each chain's length, any gaps or forks.
- **Items** in time order, each with its anchor ("Bitcoin block {n}, not checked against Bitcoin", "Timestamp pending" or "No timestamp" offline; after the online check, "Anchored in Bitcoin block {n}, {date}, according to {host}"), its text if disclosed with "text matches what was signed", or "Text withheld", and earlier revisions indented.
- A plain-words "What this proves / what it doesn't" box (§2).

Checks: every signature; batch signers are the person, or a guardian with a valid guardian link from the child; mode-3 statements, where present, bind each device (until that check is built, a statement is reported as a problem, below); batches are signed by an allowed signer and chain by `prev` and `n`; every included fact's salted hash is in a batch of its device (03 §3); disclosed facts decrypt with their key under the AAD of 04 §2; timestamp proofs commit to their batch ids. Checking a proof against Bitcoin itself needs block headers, so the offline screen shows "Bitcoin block {n}, not checked against Bitcoin" and offers an optional online check, decided 7 December 2026: a button, "Check online with {host}", with a choice of the two explorers the app ships, pressed per file and never automatic. For each distinct block height named it asks the explorer for the block's hash and its 80-byte header, and checks that the header hashes to that hash, that its merkle root is what the proof's Bitcoin attestation commits to (in the byte order of the header), and reads the block's time for the date. "Each distinct block height named" means every height any counted proof attests (a proof that attests several blocks shows the lowest offline, but all of them are asked), lowest first, at most 64 per press. A false claim at a higher block than a true one is checked and is a problem of the file; an item reads as matching only when every block its proofs name matched. A block the explorer describes with another merkle root is a problem ("A timestamp doesn't match Bitcoin block {n} according to {host}."). A check that could not be made says so ("Couldn't check block {n} with {host}.") and leaves the offline line. The explorer sees this device's internet address, the app's origin and the block numbers, not the file. The evidence file is untrusted: only a validated block height and a 64-hex hash the explorer returned are put in an address.

As built (M7):
- A fork is listed as a problem, as well as in integrity: a chain should never fork (03 §3 resends the same template).
- A fact whose counter a valid batch covers with a different hash is a problem (not the fact that was confirmed); a fact from a linked device past its chain's last batch is "Not yet confirmed", not a problem (three states, below).
- A disclosed fact must open to the item and type the file files it under, so revisions of different items can't be presented as one item's.
- A removal in any version of a binding applies its cut, fail-closed (02 §4). From a removed device only what every cut's ancestry covers counts: any other fact of it, batched later or not batched at all, is a problem and never makes up what an item says. Where a fact sits is judged in the cut's ancestry, not the longest branch, so a cut that names the shorter branch of a fork confirms what that branch covers.
- A mode-3 statement or co-sign is reported as a problem until checking them is built, never ignored.
- The verifier bounds the file before checking any signature and never stops on a malformed file: it reports it. The bounds: a name of at most 100 characters; 64 devices; 64 binding versions for a device; 20,000 batches in all; 64 guardian links; 20,000 timestamps, each proof at most 65,536 characters; 2,000 items, at most 1,000 facts for an item and 50,000 facts in all; 2,000 media files; a fact's content at most 262,144 characters and a batch's at most 32,768; at most 8 tags on an event, each at most 4 strings of 128 characters.
- A link is accepted when the person signed it; the family id is the link's own tag (the file names no family).

**Which devices are the person's.** A device key is tied to the file's person only by a batch (4461) in the file that verifies, is signed by the person (for a child: the child, or a guardian with a guardian link signed by the child naming that guardian) and whose own signed `device` tag is that key (03 §1, §3). How the file groups batches under devices is never trusted: every batch is regrouped by its own `device` tag, and one filed under another device is a problem. A file in which no batch is signed by the person has the problem "No batch in this file is signed by {name}". Export refuses such a file already, but the verifier never relies on that.

**Three states for a version.** Each version of an item is in one of three states. *Confirmed*: its salted hash is in a valid batch of its own (tied) device, chain-correct, within any cut; the screen says who signed that batch ("signed by {name}" or "signed by guardian {key}"), so a guardian's confirmation never passes as the child's own words (07 §6). *Not yet confirmed*: signed by a tied device but in none of its batches yet; allowed (§4), not a problem. *Not linked to {name}*: signed by a device no batch of the person's ties to them; a problem, and its text is never shown as matching what was signed. A version that is not yet confirmed says how its device is linked to the person: through the person's own batches, through the batches of guardian {key}, or both, whichever is true, so text a guardian's device supplies for a child's item is visible as such.

What an item says now is worked out by the app's own fold (06 §3: `l` order, edits, tombstones) over its disclosed versions from tied devices that are confirmed or not yet confirmed, with any tied device free to act (the verifier has no family record to judge authority by). A version from anywhere else can't change the text or remove the item, and the devices' own dates are never used to choose between versions. If some of an item's versions are withheld while others are shown, what it says now can't be worked out: that is a problem. A wholly withheld item shows its confirmations and "Text withheld", with a line that withheld versions can't be checked to belong to that item.

**Device labels and removals.** A device's label and platform are shown only from versions of its binding that are themselves confirmed (by the chain of the device that wrote them); otherwise the device is shown by its key with "Label not confirmed". A removal is never ignored. One that is confirmed, or carried by an identity removal (4469) signed by an allowed signer naming this device and the same cut, applies quietly. One written by a device the person's batches tie to them but not yet covered by any batch of that device is "removal not yet confirmed": its cut still applies (it can only take trust away) and it is not a problem, so a file made between a removal and the next batch doesn't read "has problems". Any other removal in the file still applies (fail-closed) and is listed as a problem, including one written by a device no batch ties to the person, or by a device removed before it.

**Media and the text that names it.** A media file decrypts with its file key and matches its hash. It is tied to its item when any disclosed version from a tied device names it with that key (an edit that later dropped the photo still ties it). A file in an item whose text is shown that no version names is a problem ("a file this item doesn't name"). A file in an item whose text is withheld opens but nothing ties it to the item; the screen says so, and it is not a problem.

**Timestamps.** Each timestamp in the file counts for its batch only when the batch is in the file and belongs to a device tied to the person, the proof reads within bounds, and its starting digest is that batch's id (the first bytes are compared before any of the proof is replayed). A timestamp for a batch that isn't in the file, or isn't in the right form, is a problem ("A timestamp proof is for a batch that isn't in the file, or isn't in the right form."); a proof for a batch in the file that is on no chain of a device tied to the person is not read. At most 4 distinct proofs are read for a batch, and the replay work of all proofs read is bounded (64 MiB of bytes the proofs' operations read; real proofs need kilobytes); a file that goes past that says some of its timestamps weren't read, and has problems, so it never reads as clean. A timestamp whose proof does not start from its batch id is a problem ("A timestamp doesn't belong to its batch."), and so is one that cannot be read ("A timestamp can't be read."). Each item shows, from its latest version's confirming batch: "Bitcoin block {n}, not checked against Bitcoin" when a counted proof names a Bitcoin block (the lowest if several); "Timestamp pending" when counted proofs hold only a calendar's promise; otherwise "No timestamp" (a proof of an unknown notary only is no timestamp). A block is shown by number only: the offline screen has no block header, so no date. Offline the block is the proof's claim, which the screen has not seen, so it never says "anchored" or "checks out". The "Anchored in Bitcoin block {n}, {date}, according to {host}" form belongs to the online check.

`/verify` starts nothing: visiting it doesn't start the app (no device database, profile, sync or network), even on a device whose one profile has no lock (which any other route would open at once). The app starts the first time the route is anywhere else. Reaching `/verify` from inside the app (the export screen's link) leaves the open session as it was. Reading a file uses no network; only a press of "Check online with {host}" contacts anything.

## 6. Not in v1

Peer marks (third parties vouching for a claim), Open Badges / xAPI export, an AI-written narrative summary, a public hosted verify page outside the app.
