# M4 storage mode switch

Settings, Storage lets the managing guardian (or the adult of a family of one) turn on mode 2, edit its relays and media servers, or go back to mode 1. The screen shows the form only when the accepted record names the viewer as managing with no handover pending (`StorageView.changesAvailable`); everyone else sees the read-only status. A family in mode 3 sees that this version cannot change it.

## Choice and checks

`app/storage-mode.ts` owns the flow, following the member-edit flow (`family.ts`): `beginStorageMode`, `runStorageMode`, `cancelStorageMode`, `readStorageMode`, flow name `storage-mode`, sealed progress `storagemode` in the guardian's KeyStore. `normalizeStorage` runs the browser endpoint codec (injected, never imported by `app/`) over the lists: spaces trimmed, blanks dropped, every address in canonical form, sorted, duplicates removed. Mode 2 needs at least 1 relay (2 until 14 December 2026), and the confirmation warns when there is only one; at most 16 relays and 16 media servers; every address passes the codec (relay `wss://`, media a bare `https://` origin) and its canonical form is at most 256 characters, the record parser's limit. The limit is checked on the canonical form, not the typed text, because canonicalisation can lengthen an address (non-ASCII characters become percent-escapes); only an absurd typed length (over 1024) is refused before the codec runs. Media servers are optional. A choice equal to the accepted storage is a no-op (`changed: false`); the lists are compared as sets, so the same servers in another order are not signed again. Refusals before anything is saved or the signer is asked: `read-only`, `no-family`, `not-managing-guardian`, `unsupported-mode` (mode 3), `running`, and the five list problems.

## Flow

1. The person confirms in Fathom (`Confirmation` kind `storage-mode`: current mode, chosen mode, the lists). Mode 2 with media servers shows the spec 05 §1 media warning in its exact words; mode 2 without them says photos and recordings stay on the device and in the export; mode 1 says sync stops for every device and data already sent stays where it was sent. A record that moved on while the dialog was open is confirmed again.
2. `signAndSaveVersion` signs `nextRecord(prev, { storage })` (every other record field, guardian links included, is kept) with the sealed template and the exact accepted base (`expectedRecord`), and saves the `family` fact. A competing same-version record leaves the slot in place and the flow waiting; the next run asks again against the winner.
3. The relays the change left are noted (see below) and the progress is deleted: once the record is accepted the switch is done and nothing of it can be left stuck.
4. For mode 2 the outbox is then seeded, best effort, with `seedOutboxHistory({ expectedRecord, maxRows: 1024 })` in a loop until `more` is false. It is local only, idempotent and a step of its own (`runStorageSeed`, flow `storage-seed`, no signer): the screen registers it whenever a session's accepted record is mode 2, and again after a storage change finishes, so a refusal (`invalid-existing-queue`, `storage-error`, no progress) shows in Settings, Storage as a plain problem with Try again and a reopened profile tries again. `not-writer`, `closed`, `aborted` and `stale-record` leave it waiting.

Progress that cannot be read (`Corrupt`) is dropped by `beginStorageMode`, `cancelStorageMode` and `runStorageMode`, and reads as none for the screen (`peekStorageMode`), so one bad sealed value cannot stop the family flows.

## The relays a change left

When a change replaces mode-2 storage, `storagetransition` in the sealed KeyStore gets `{ record, at, mode: 2, relays, media }` (the previous lists, the accepted record's event id, the time in seconds), once per record. `readStorageTransitions(ks, now)` returns the entries from the last 30 days (`OLD_RELAY_REPAIR_DAYS`); `peekStorageTransitions` reads an unreadable value as none. The sync lanes consume them ([relay changes](m4-relay-changes-and-deletion.md)). An unreadable value never sticks the switch: the new note replaces it, and a note that cannot be written at all is reported and skipped, so the progress is always cleared once the record is accepted (only the old-relay repair is lost).

## A second change straight after the first

The Storage screen offers the next change as soon as the first's progress is gone, while its run may still be seeding. Registering the flow's id again replaces its scheduler slot, and `addPending` (`app/runtime.ts`) ties a detached run's result to the registration that started it: the new registration waits for the old run to end, then runs its own. Before this the old run's `done` ended the new registration, nothing ever ran the change, and the screen stayed on "Working on it" until a reload (hosted CI, 1 November 2026; 21 of 40 repeats failed under CPU load, 0 of 40 after).

## Suggested relays

`app/suggested-endpoints.json` is the starting list that ships with Fathom: three public relays and no media server (the spec names none; testing the list is spec 17 P2). It only fills the editable form text; nothing is applied unseen.

## Tests

`storage-mode.test.ts` (choice rules, flow, refusals, resume, stale record, read-only tab), `storage-form.test.ts`, `StorageForm.test.ts` and `ConfirmStorage.test.ts` (server-rendered markup of the form states and the confirmation text), `family-host.test.ts` (host wiring) and `test/e2e/storage-mode.spec.ts`.
