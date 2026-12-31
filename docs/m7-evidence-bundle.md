# M7: evidence bundle and the verify screen

Spec 10 §4 (evidence bundle) and §5 (verify screen), as built. Code: `src/lib/core/proof/` (format, builder, verify core), `src/lib/app/proof-export.ts`,
`src/lib/ui/proof/` (export and verify screens), `src/routes/verify/+page.svelte`, the `?proof` query on `src/routes/timeline/+page.svelte`, and `portfolioProofSelection` in `src/lib/views/portfolio.ts` (a portfolio's selection, below).

## The file, format version 1

One JSON file, UTF-8, extension `.fathom-proof`, at most 100 MB (100 × 1024 × 1024 bytes) including media. Nothing is added around the JSON. Top level:

| Field | Value |
|---|---|
| `format` | `"fathom-proof"` |
| `version` | `1`. A reader that meets a higher number says a newer Fathom made it. |
| `made` | Unix seconds when the device made the file: a display hint, like `created_at`. |
| `person` | The person's pubkey (64 hex). |
| `name` | The display name the person chose for this file (0–100 characters, trimmed). |
| `devices` | One entry per device whose facts are included, then one per device that wrote an included binding or removal: `{ device, binding, batches }`. |
| `links` | Guardian links (4465, signed by the person) for every guardian who signed a batch in the file, taken raw from the head family record. |
| `timestamps` | `{ batch, ots }` for every `timestamp` fact whose batch is in the file: the batch id and the latest OpenTimestamps proof (base64) as stored. |
| `items` | The chosen items, in the chosen order: `{ item, type, facts, media? }`. |

A device entry:
- `device`: the device pubkey.
- `binding`: every accepted version of the device's `device` fact in its person's vault, oldest first by `l`, each `{ event, key }`: the signed 4460 as stored and its
  per-fact key (64 hex). Disclosing the binding is what shows which device keys belong to the person (spec 10 §4), so these keys are always included. Mode-3 statements and
  co-signs, when they exist, travel inside these facts. Empty for a device that is in the file only for its chain (below).
- `batches`: every signed 4461 of the device's chain held in its person's vault (taken out of their `batch` facts, closing batches carried by another device included), by
  `n` then id, forks included, so gaps and forks stay visible.

An item:
- `item` (32 hex) and `type` (`entry`, `project` or `todo`).
- `facts`: every accepted fact of that item in the person's vault (every revision, ticks of a to-do, a tombstone), oldest first by `l`. Each is `{ event, key? }`: `key` is
  the fact's per-fact key (spec 04 §2: HKDF of the tier key with the fact's own salt) when the person left "Show its text" on, and absent when the text is withheld.
- `media`, only when the person chose "Include its photos and recordings": `{ sha256, key, data }` per blob any version of the entry names (posters included): the blob
  address, the per-file key and the encrypted blob in base64. A blob the device does not hold is left out and counted.

Keys: the only key material is per-fact keys (chosen items' and the bindings') and per-file keys of included media. Never a tier key, root, epoch key or device key; a
tier key is looked up inside the core session, used once to derive a fact key and zeroed. A test builds a bundle through the real session and scans it, in hex and base64,
for every value the device's key store ever held, every tier key and the device and identity keys.

Known limit (reported to the spec): a disclosed entry's text includes its media references, which carry each file's key and hash. So "Show its text" with media left out
still gives the reader the keys to that entry's files; the export screen says so in one line.

Which devices go in (spec 03 §1): only a device whose chain in its person's vault has a valid batch signed by someone a verifier accepts for this person: the person, or
for a child a guardian with a guardian link from the child in the head record (`linkedDevices`, using the ledger's own chain). A verifier can tie nothing else to the
person, so the facts of any other device are left out and counted ("leftOut"); an item left with none of its versions is left out altogether ("skipped", as is an item
with more than 1,000 versions). If that leaves an item without its create, the verifier shows its versions but not what it says now. Then, for every included device,
the chain of each device that wrote one of its binding versions (a device bound by another of the person's devices, a removal written by another device, or for a child
a guardian's device) goes in too, with an empty `binding`, so the verifier can confirm those binding versions and removals. For a child this discloses the guardians'
device keys; the export screen's bindings line says so.

## Making one

Timeline → "Make an evidence file" (`/timeline?proof`, a query rather than a route so the first-load route table does not grow). The screen lists the viewed person's
entries, projects and to-dos done (not removed positions); per chosen item, "Show its text" (on by default) and, for an entry, "Include its photos and recordings" (off by
default); a name for the file (the person's name by default). Two lines say what is revealed: the bindings line from spec 10 §4, and the media-keys line above.

The selection handed to the builder is explicit: `{ person, name, items: [{ item, type, showText, includeMedia }] }` (`ProofSelection`), so a portfolio hands over its
own (next section).

### From a portfolio (spec 10 §3 output 2)

A portfolio page has a screen-only link "Make an evidence file from this portfolio" to `/timeline?proof=<portfolio id>&owner=<pubkey>`: the same lazy screen, with a value on the `proof` query (a bare `?proof` still opens the screen with the viewed person's whole list), so the route table is unchanged. The person is the portfolio's owner (`owner`, if it names someone on this device, else the person being viewed), as on the portfolio page. The screen then lists only the portfolio's items (`portfolioProofSelection`, `docs/m7-portfolios.md`), in the portfolio's order, all chosen, "Show its text" on for each and "Include its photos and recordings" on only where the portfolio's `include_media` says so (an entry's only); the person can still switch any of them off. A line names the portfolio; a second line counts the items this device can't offer ("1 item in this portfolio can't be offered on this device, so it is left out." and the plural), which are not in the list. A portfolio that is not there gives "not found" and a link back. The back link returns to the portfolio. The switches are seeded once, when the portfolio first reads, so a later change on the page is the person's. Everything else is the same screen: the name field, the bindings and media-keys lines, the unconfirmed and left-out warnings with "Make it anyway", refusal with no batches, the what-went-in summary after the save. The portfolio's comments and title are not put in the file.

Rules:
- A chosen item with any version not yet in a batch: "{n} items aren't confirmed yet; they'll show as unconfirmed."; a chosen item with versions from a device that
  would be left out: "{n} items have versions from a device with no confirmed batch. Those versions will be left out." Either shows "Make it anyway". Changing any choice
  after the warning clears it, so the next press checks again.
- No batches for the included devices, or every chosen version left out for having none: refused (`no-batches`). Nothing chosen, or nothing held for the choice: `no-items`. Over 100 MB: `too-large`. A chosen fact this device
  can't derive a key for, or a missing raw event: `unreadable`.
- After the save: items, with text shown, with text withheld, media files, media left out because it isn't on the device, items with versions left out, and items
  left out altogether.
- Saved through the platform's file save: a browser download, Android's save picker, or the desktop save dialog (new file kind `proof`, filter "Fathom evidence",
  `.fathom-proof`). Android's picker (`FathomFilesPlugin`, rule in `SaveAllowList.kt`) takes exactly three kinds, each only with its own type: `.fathom` as
  `application/octet-stream`, `.ics` as `text/calendar`, `.fathom-proof` as `application/octet-stream` (opaque, so Android adds no `.json` to the name; the check still opens an older `.fathom-proof.json`). Never a hosted link.

The core session's `proofBundle(selection)` builds it (`core/proof/collect.ts`, loaded on first use); the app layer's `makeProof` encodes it as UTF-8.
The screen calls `exportProof(session, selection)`, which asks the open session for its store alone. It needs no signer and none of the family's keys, so a child makes the
file in their own profile, whose session refuses `withHost`.

## The verify screen

`/verify` is a bare route: no sign-in, no profile opened, no network. The layout doesn't start the app on it (`ui/shell/start-gate.ts`): a visit opens no device
database, so no profile and no sync, even on a device whose one profile has no lock (any other route opens that at once), and a browser that blocks IndexedDB can still
verify. The app starts the first time the route is anywhere else. Reaching `/verify` from inside the app (the export screen's "Check an evidence file" link) leaves the
open session as it was, syncing as usual; verifying itself uses no network. Pick a file (a file input) or drop it. The file's size is checked before it is read; the pure verify
core (`core/proof/verify.ts`, loaded when a file is chosen) runs in the page and never throws: a hostile file gives a report with problems.

Bounds checked before any signature: 64 devices, 64 binding versions per device, 20,000 batches, 64 links, 20,000 timestamps, 2,000 items, 1,000 versions per item, 50,000
facts, 2,000 media files; each event at most 8 tags of at most 4 strings of at most 128 characters; fact content at most 262,144 characters, batch content at most 32,768.

Who the file's devices belong to (spec 03 §1, §3): a device key is tied to the file's person only by a batch in the file that verifies, is signed by the person or
by a guardian with a guardian link from the person, and whose own signed `device` tag is that key. How the file groups batches under device entries is never trusted.
A device with no such batch is "not linked" to the person.

Checks, in this order (later ones depend on earlier ones):
1. Every signature (bindings, batches, links, facts, carried identity removals).
2. Guardian links: signed by the person, `p` names the guardian (the family id is the link's own tag). Allowed batch signers are the person and those guardians.
3. Batches: parsed strictly (03 §3, 06 §1); every batch of every entry is pooled and regrouped by its own `device` tag, and one filed under another device's entry is a
   problem. Each batch signed by a key that isn't allowed is a problem; each device's chain is walked by `prev` and `n`, following the longest valid continuation (ties:
   lower event id). A gap is a problem (not repeated when a refused signer already explains it); every fork is a problem. A device is tied to the person when its chain
   has a valid batch. A file in which no device is tied has the problem "No batch in this file is signed by {name}".
4. Bindings: each version opens with its key under the AAD of spec 04 §2 and is a `device` fact with item `SHA-256(device)[:32 hex]`; one that can't be read is a problem.
   A device whose facts are in the file needs a readable `create` naming it. A `statement` or `cosign` is a problem: this version can't check mode-3 statements, so it
   never ignores one. Binding fact ids count once in the file, like item facts.
5. Removals: every removal in any readable binding version applies its cut, whoever wrote it (fail-closed, 02 §4: a cut only takes trust away). From a removed device
   only what every cut's ancestry covers counts.
6. Where each fact sits: its salted hash at its counter's place in its device's chain, or for a removed device in every cut's ancestry (so a cut naming the shorter
   branch of a fork confirms what that branch covers). Each place is found by binary search over the chain's contiguous ranges.
7. Binding versions are then judged: a device's label and platform come only from binding versions that are themselves confirmed by the chain of the device that wrote
   them; otherwise the screen shows "Label not confirmed". A removal that is neither confirmed nor carried by an identity removal (4469) signed by an allowed signer,
   naming this device and the same cut, is a problem (its cut still applies).
8. Each item fact is in one of three states. Confirmed: in a valid batch of its own tied device, within any cut; the version says who signed that batch (the person, or
   guardian {key}). Not yet confirmed: from a tied device, in none of its batches yet (spec 10 §4 allows it; not a problem). Not linked to the person: from a device no
   batch of theirs ties to them; a problem, and its text is never shown. A counter a valid batch covers with a different hash, and a fact of a removed device outside its
   cut, are problems too ("Not counted").
9. Disclosed facts open with their key under the AAD (kind, `v` tier, header epoch, the event's pubkey); the key commitment ties the key to the signed ciphertext. The
   opened content must be the item and type the file files it under, so revisions of different items can't be stapled together.
10. What an item says now: the app's own fold (`foldItem`, spec 06 §3: `l` order, edits, tombstones) over its disclosed versions that are confirmed or not yet confirmed,
   with any tied device free to act (the verifier has no family record to judge authority by). Nothing else can change the text or remove the item, and the devices'
   own dates never choose between versions. An item with some versions withheld and others shown is a problem ("what it says now can't be worked out"); a wholly
   withheld item shows "Text withheld" and a line that withheld versions can't be checked to belong to that item.
11. A fact id counts once in the whole file: one listed twice, in one item, under two items or also as a binding, is a problem and counted once.
12. Media: base64 decodes, the hash matches, the file opens with its key. It is tied to its item when any disclosed version from a tied device names that hash with that
   key (an edit that dropped it still counts). A file in an item whose text is shown that no version names is a problem; in an item whose text is withheld it opens but
   nothing ties it to the item, which the screen says, and is not a problem.
13. Timestamps (read offline with the proof reader, `core/proof/ots.ts`; see `docs/m7-timestamps.md`). Each `timestamps[]` entry is checked in this order. Not base64 of at A Bitcoin anchor also carries `higher`, every other height its counted proofs name; the screen shows the lowest, and the per-press online check asks all of them (at most 64), so a false claim at a higher block than a true one is found and reported as a problem (`docs/m7-timestamps.md`, the online block check).
   most 65,536 characters, or for a batch not in the file: a problem ("A timestamp proof is for a batch that isn't in the file, or isn't in the right form."). The proof's
   first bytes are compared with the batch id (`startsFromBatch`: magic, version 1, SHA-256 file hash, the 32-byte digest) before anything is replayed; a proof that does not
   start there is a problem ("A timestamp doesn't belong to its batch."). A proof for a batch that is in the file but on no followed chain of a device tied to the person
   (a stranger's batch, the shorter branch of a fork) is not read and counts for nothing, with no problem of its own. Otherwise the proof is read within the reader's
   bounds when a version its batch confirms is met (so the proofs of the batches the included items sit in are read first, however many other timestamped batches the
   file carries), and the rest afterwards, for their problems: one that does not parse is a problem ("A timestamp can't be read."), and a parsed one counts for its batch.
   Caps, so a flood of timestamps cannot make the check slow: at most 4 distinct proofs are read for a batch (`MAX_PROOFS_PER_BATCH`, the timeline's bound too), and the
   replay work of all proofs read is bounded by one budget for the whole file (`MAX_PROOF_WORK_PER_FILE`, 64 MiB of bytes the proofs' operations read, as `work` in the
   reader's result; a proof that can't be read is charged the most it could have cost, 4 MiB). It is checked before each proof, against that worst case, so no proof is read
   unless 4 MiB of the budget is still unspent and the total never passes 64 MiB, however the proofs are spread over batches. A real proof costs a few kilobytes, so thousands fit; a hostile file stops at a fraction of a second of hashing.
   A proof past a cap is not read and counts for nothing; the 4-proof cap is silent (the same text repeated is one proof), but spending the work budget is a problem ("The
   file's timestamps ask for more work than this screen does, so some weren't read."), so a file that was not all read never reads as clean. A counted proof gives its
   batch the lowest Bitcoin block it attests with a 32-byte message, else "pending" if it holds a calendar's promise; a proof of an unknown notary only gives nothing.
   **Nothing is checked against Bitcoin:** the block is the proof's claim.

A version's anchor comes from its own confirming batch (the one on the chain actually followed). An item's anchor is that of its latest version (what it says now), as the
timeline reads an item; an earlier version shows its own in the version list. The latest version does not depend on the order the file lists the facts in. When every
version of an item has its text shown, versions are ordered by `l` (spec 05 §3), ties by event id, as the app orders them. A withheld version hides its `l`, so an item with
any withheld version is ordered by what the file's structure gives instead: versions in no batch yet are the newest, then by the counter of the batch confirming them, then by
the fact's own counter on its device, then by event id. On one device that is the order the versions were written in; across several devices it is arbitrary but fixed, and a file
author can't change it by reordering. The last in that order is the item's latest; the version list on the screen shows the same order. Each is "Bitcoin block {n}, not checked against Bitcoin", "Timestamp pending" or "No timestamp".

Headline: "This evidence file has problems" when any check failed (with the list); otherwise "{n} of {m} items have a Bitcoin timestamp, not checked against Bitcoin", n
counting the items whose anchor names a Bitcoin block. There is no "checks out" headline: the report's headline type has no such kind, so no file can reach it while
nothing is checked against Bitcoin offline. The per-press online check (`docs/m7-timestamps.md`) can change the headline to "{n} of {m} items have a Bitcoin timestamp matching {host}" (or to "has problems" on a mismatch), but never to "checks out": the hash and the header come from one explorer, so it is that explorer's copy of the chain, not Bitcoin checked independently. A Bitcoin anchor in the report carries `roots`, the distinct 64-hex messages the counted proofs commit to at its block, for that check. The wording says "evidence file" where spec 10 §5 says "record", because
"record" is a style word (13 §2) and the verify screen has no profile and so no style, and a bare "proof" claims more than an unchecked file shows.

The screen then shows integrity (the name in the file, the person's npub, when the file was made, guardians who signed, and each device's confirmed label and platform
or "Label not confirmed", short key, whether it is linked, chain length, gaps, forks and removal, "Removed; none of its batches count" for a cut of 0), the items in
time order (by their earliest `created_at`, which is the device's own claim, not checked; each version's date and the file's `made` time are shown as the device's own,
not checked) with what each says now, the latest version's state ("Confirmed in batch {n}, signed by {name}" or "signed by guardian {key}", "Not yet confirmed",
"Not linked to {name}", "Not counted"), "Bitcoin block {n}, not checked against Bitcoin", "Timestamp pending" or "No timestamp", photos a disclosed version names, and every version in
a collapsible list; and the "What this proves / what it doesn't" box in plain words (spec 10 §2). The "doesn't prove" list includes two offline limits: a guardian link
is checked as signed, not as still in force, so one withdrawn later can't be detected; and a holder can leave out a binding version that carries a removal without an
offline verifier noticing.

Known edge (honest file with problems): guardian links come from the head family record only. A guardian removed from the family later leaves their old batches
"signed by a key that is neither the person's nor a guardian's they linked". A child's own profile may not hold a guardian's device chain, so a removal written by that
device shows as not confirmed when the child exports.

## Tests

- `src/lib/core/proof/verify.test.ts`: real sealing, batching and signing (`test/fixtures/proof.ts`, with per-device counters): a valid bundle, revisions and what an
  item says now, timestamps (a proof built over the batch id with a Bitcoin attestation, pending only, unknown notary only, a proof of another batch, unreadable and hostile proofs, the per-batch cap and the file's replay budget, proofs of many other batches ahead of the item's, a stranger's batch, and only the batch on the chain followed), tampered ciphertext, a substitute fact at a batched counter, a wrong key, a
  mismatched item, duplicates (a binding listed as an item's version too), a gap, a fork, a stranger's batch, a guardian with and without a link, a link signed by
  someone else or naming another guardian, an unbatched fact, an unknown device, an unreadable or missing binding, a mode-3 statement, media (good, changed, withheld
  text, unnamed by shown text, named only by an earlier version); attribution: a stranger's device with a forged later edit, a whole file in someone's name with no
  batch, a stranger relabelling a device, a device bound by another device with and without that device's chain, a batch filed under the wrong device, a not yet
  confirmed edit, a stranger's tombstone, part of an item withheld; removals: confirmed by another device, unbatched and later-batched facts of a removed device, an
  unconfirmed removal, identity removals (right signer, device and cut, or not), a cut naming the shorter branch of a fork; oversize, malformed, newer version, bounds,
  empty, and every single-field corruption of a valid file.
- `src/lib/app/proof-export.test.ts`: through the real core session: self-bind, saves with a photo and an edit, a batch, a later unbatched save; the bundle verifies with
  no problems; the summary; the key scan; refusals (`no-items`, `no-batches`).
- `src/lib/app/proof-export-child.test.ts`: a family on one device through the real sessions: the child writes on their tablet profile, their linked guardian signs the
  closing batches and removes the old device (with the guardian's identity removal), and the guardian's evidence file for the child verifies with no problem, every
  version saying the guardian signed it; with the link replaced by one not signed by the child, or one naming another guardian, nothing is tied to the child. The child also makes the file in their own profile, and from their own portfolio, with no signer.
- `src/lib/ui/shell/start-gate.test.ts`: the layout never starts the app on `/verify`, and starts it once on any other route.
- `src/lib/platform/android/files.test.ts` and `android/app/src/test/.../SaveAllowListTest.kt`: Android's save picker takes `.fathom-proof` as `application/octet-stream`, and
  each of its three kinds only with its own type.
- `test/e2e/verify.spec.ts`: save an entry, batch it, make the file from the timeline, check it on `/verify` in a fresh browser context (no profile, no other origin, no
  websocket, axe), the same file with a hand-made Bitcoin timestamp proof added (the block shows as not checked, never "checks out") and with a proof of another batch
  (a problem), and a tampered file; and on a device whose one profile has no lock, `/verify` opens no database, worker, websocket or lock and contacts no other
  origin, while the same marks on `/` show the app starting.
