# M4 sync foundations

The first M4 slice implements durable queue migration, guarded local preparation/completion, a pure planner and an injected driver. The product still uses its existing single-device flows: no relay or media adapter is attached, no public publication occurs, and mode 1 remains the default. The full integration checks pass for this local foundation checkpoint.

## Persistence

Profile schema 2 identifies queue rows as `event:<event id>` or `blob:<SHA-256>`, retaining separate `type` and `ref` fields. Equal reference strings in the two namespaces coexist; physical deletion matches type and reference. Save still commits exact signed wire, counters, payload and queue together.

`planOutboxV2` validates the complete old queue before producing a write. Identical legacy/canonical aliases deduplicate; conflicting receipts, dependencies or retained metadata refuse migration. Finite negative/fractional housekeeping times survive, since they are clock hints. Retry counts remain nonnegative safe integers. Unsupported schemas and malformed rows fail before sealed-meta keys are created. The memory/custom-store writer migrates atomically under the normal write lock; readers do not migrate.

The IndexedDB version-change transaction migrates queue identities and the clear schema marker together. It also creates `blob-meta`, backfilling one ciphertext row at a time. Blob writes/deletions update that derived index in the same transaction. `Store.blobMetadata(hashes)` returns requested held hashes, byte lengths and upload receipts without loading their ciphertext. Derived sizes require actual `Uint8Array` payloads. Failed upgrades leave the original physical version, queue, blobs, drafts and marker intact. Both adapters isolate nested metadata on input and output. Export format and signed bytes are unchanged.

## Session port

`Fathom.outbox()` lazily returns `OutboxSessionPort`. `FathomDeps.outboxEndpoints` supplies a trusted endpoint codec; an absent codec blocks dispatch. An optional `outboxMediaPolicy` supplies explicit consent and a changing revision. A configured server URL alone never supplies consent.

`read()` projects metadata and positive source eligibility. `prepare(candidate, configurationRevision)` and `complete(token, outcome)` use the existing writer lock, reread current sources/configuration/barriers and perform no network I/O. Restore's internal blob/barrier commits now use that same lock. Transport awaits belong outside it.

Preparation requires a stored canonical kind-4460 event whose ID, author, tier and counter match its wire, current ledger acceptance, and positive item-authority proof. `FamilyModel.acceptedFactIds` captures accepted contributors before a display purge, so authorized history retained until physical erasure remains eligible. Refused, held and ignored facts do not gain authority. Valid-pending classification and complete repair remain later work. Bare identity events and unclassified gift wraps are blocked, including child-identity root locks.

The returned payload contains the exact stored wire or one rehashed ciphertext blob. Tokens are object-identity-bound to this session, typed queue identity, source bytes, configuration/policy revision and generation. They are single-use even if persistence fails. Completion merges only the endpoint into a still-existing current row; simultaneous endpoint ACKs do not overwrite each other. A late response cannot recreate erased rows. Close, release, invalidation and fresh endpoint generations discard their tokens. A failed durable ACK stays retryable with identical bytes and no new fact counter.

Media dependencies are recomputed from signed content, including posters, and unioned with queue hints. Planning reads metadata; only a reserved upload reads payload bytes. Event release requires current upload quorum or an explicit device-only decision retaining local bytes. Genuine durable blob-queue receipts can establish remote quorum when local bytes are missing; a typed barrier overrides every receipt. Missing bytes never authorize another upload. Unknown consent, unauthorized references and invalid configuration block the affected work.

Saving or reissuing an entry can name ciphertext already held without a blob queue row. In a network storage mode the same save creates the missing row from held metadata and its existing upload receipts. The typed blob barrier excludes removed media and existing queue rows keep their receipts and deadlines.

## Planner and driver

`core/sync/outbox.ts` contains the value contracts, retry reducer, quorum and planner. WHATWG URL handling stays in `platform/browser/sync-endpoint.ts`; the session checks that normalization covers the accepted record's addresses. Aliases count once. Mode 3 remains unsupported.

Quorum requires at least one current target and acceptance by `min(2, targets)`, while attempts to remaining targets continue. Explicit refusals remain distinct from unknown/network failures. Real failures back off 5, 10, 20, 40, 80, 160, 320 and then 600 seconds. Offline/cancellation consume no failure. Accepted receipts remain sticky. A genuine fresh connection or foreground transition resets backoff; ordinary snapshot/focus changes do not.

`createOutboxDriver` uses injected clock, timers, environment, cancellation and token-free transport ports. It runs separately from identity-signing rounds, with four event slots and one blob slot including reservations, one operation per endpoint/lane, and independent cyclic cursors. Blocked media does not pin unrelated text. Hide/offline/writer loss/stop invalidates work before aborting it; an adapter ignoring abort keeps its endpoint slot quarantined until it settles. Old success or failure cannot alter a newer generation. Cleanup failures are isolated so other tokens, timers and listeners still clear.

A genuine new connection cancels obsolete matching reservations and clears only that endpoint's temporary suppression. Duplicate notifications do not repeatedly reset work. Storage faults get a separate five-second health wait rather than endpoint failure counts. Future clock outliers beyond the maximum backoff allow an immediate probe rather than a perpetually sliding delay. Legacy fractional deadlines are scheduled at an observable second boundary to avoid rapid polling with an integer-second clock.

Settings → Sync → Sync now invokes the running publish driver's manual trigger. It releases temporary holds for attempts that could not run and replans using the existing durable receipt deadlines. A two-note host test uses real Core saves and controlled transport outcomes. Each note waits for quorum on its own attachment, and a successful retry on the missing media server releases the second note.

In an adult profile, Settings → Sync → Saved sync queue → Media delivery details lists below-quorum attachments by queue ordinal and configured media server. Each endpoint shows acceptance, a refusal (with a fixed HTTP status when available), a saved retry and any future deadline, or no saved result. Retry reasons are limited to known connection, timeout and upload verification results. A saved retry can separately identify a busy local upload slot or a server response that failed verification. Older generic protocol receipts do not show whether the server replied. The panel shows an existing eligibility blocker and, after Refresh status, any current upload authorization or preparation hold for that endpoint. Preparation distinguishes invalid saved ciphertext and invalid upload size from other preparation holds. These holds are bounded, in memory and scoped to the current publish generation and queue revision. An absent result establishes neither dispatch nor failure. Item details contain no note content, hashes, keys, raw error text, or wire data. Viewing or refreshing them reads local state and does not start network work.

The saved queue reports “Waiting for photos and recordings to reach enough media servers” for uploadable media and the events it blocks while media quorum is pending. Once a blob has enough receipts, it leaves this wait count even if copies to other servers are outstanding. The per-server panel continues to show those pending copies and refusals.

## Opening cancellation

`OpenProfileOptions.signal` cancels provisional runtime opening; the runtime aborts the previous intent before queueing close/switch. `FathomDeps.signal` carries cancellation through core opening, schema preflight, meta-vault and keyring acquisition. Nested `OpeningScope` ownership immediately wipes known application-owned copies/releases acquired leases, then disposes late resources without touching a newer cached-keystore generation. A successfully returned session detaches the opening signal and uses ordinary close.

Protected pending PIN/biometric opens obey the background lock timeout, including elapsed-time checks when browser timers were suspended. Grace opens retain their existing behavior. Cancellation of one's own stale intent is not shown as a wrong PIN or corruption. Browser-owned crypto cannot be erased through promise cancellation, and a stuck authenticator inside the cached KeyStore's serialized provider queue may still delay a same-profile retry; another profile can proceed.

## Verification and next work

Focused tests cover genuine v1 upgrades/rollback, same-value namespace separation, nested metadata copying, exact wire, positive authority, pre-purge history, media consent/quorum, failed ACK persistence, restore/deletion races, cancellation and partial-key cleanup. Independent reviews cover migration, opening, authority and the restore/outbox lock boundary. The final independent planner/driver review is approved. Full validation passed: 154 unit-test files with 2,829 tests; 50 browser flows and the performance scenario; zero Svelte errors or warnings; and the production CSP, fake-signer exclusion and bundle checks. Performance opens measured 1,369, 1,471 and 1,341 ms (median 1,369 ms), with restore at 9,196 ms. Initial production JavaScript is 233.3 KB gzip against the 250 KB budget.

Next: strict NIP-01 ACK and NIP-42 device-auth fixtures, lazy transport/runtime attachment, sync status and explicit mode transitions. The existing document CSP allows only this origin and signer relays, so arbitrary configured storage endpoints need an explicit reviewed transport/CSP design. Catch-up, repair, sent-wrap provenance, remote deletion, full children-media consent UI, audience withdrawal and member rotation/removal remain M4 obligations. No queue primitive alone establishes complete multi-device sync.

The follow-on [relay transport checkpoint](m4-relay-transport.md) adds strict local relay fixtures, the device-AUTH capability, lazy worker transport and further quiet-child lifecycle hardening, with its own final integration results.

The separate [Core candidate selection](m4-candidate-selection.md) narrows this finite operation using its already captured private inventory generation and original scope. It shares ingress budgets and owns queued work through settlement. It grants no transport or Runtime payload-fetch permission; the comparison acknowledgement and Settings comparison remain metadata-only.
