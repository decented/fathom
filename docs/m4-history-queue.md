# M4 accepted-history queue maintenance

This slice follows [local Storage and Sync status](m4-local-status.md). Mode-1 saves do not create outbox rows, including the family fact that changes mode 1 to mode 2 while the old mode is still current. An explicit local maintenance capability initializes missing queue rows after the exact new record is accepted. It does not change storage mode or activate transport.

`Fathom.seedOutboxHistory({expectedRecord, maxRows?, signal?})` uses the existing core writer lock. Each call inserts at most 128 missing rows by default, with a hard maximum of 1,024 across both event and blob namespaces, in one atomic transaction. Repeating the call recomputes missing work from the current inventory. No persisted cursor can skip a lower-ID arrival or a fact that becomes authorized after a refold. The existing Store reads full inventory; the write count is bounded.

Facts require the exact same positive stored-wire, ledger, item-authority and typed-barrier proof as eventual outbox preparation. Existing queue rows, receipts, refusals, backoff, dependency hints and future JSON metadata are left untouched. The initializer never rewrites or re-signs an event, takes a fact counter, changes keys/schema, probes a server or requests an identity signature.

Dependencies come from authenticated opened fact content, including facts already queued. Missing held blob rows are initialized only for positively referenced, nonbarred ciphertext, using derived blob metadata without reading payload bytes. Genuine stored upload receipts initialize those new rows; they do not supply public-media consent. Missing bytes retain their event dependencies without fabricated blob work. Malformed existing queue or missing/malformed metadata for held bytes refuses the batch.

Results distinguish committed work, unchanged inventory and refusal. Counts and `more` refer only to accepted facts and referenced held blobs in that locked inventory. Excluded wrap and missing-blob diagnostics prevent a completed local scan from implying complete publication. All unclassified gift wraps and bare identity events remain excluded; child-identity root locks gain no public permission. Retained authorized history remains eligible until physical erasure, and event/blob barriers remain independent even for equal hex references.

Cancellation, close, writer state and accepted-record checks run before reads and commit. Cancellation cannot undo a transaction already dispatched to the platform. Successful insertion wakes only local outbox observers, without publishing a snapshot or triggering scheduler/label/exchange work. Runtime, status screens, startup and foreground handlers do not call this capability automatically.

## Remaining integration

A confirmed mode-switch flow still needs an atomic resumable trigger for history enrollment. Typed wrap provenance/fan-out and connection-role separation, authenticated media consent/upload, receive/catch-up/repair/deletion, storage transitions and device-wide pool ownership remain M4 gates. The current transport factory stays unattached.

## Validation

Independent source reviews approved the positive proof, insert-only persistence, metadata receipts, cancellation and notification boundaries. All 97 focused cases passed: 64 new history cases plus the existing outbox owner/planner tests. Central gates passed: 170 files / 3,099 unit tests; type, purity, literal, privacy and Svelte checks; 58 browser flows plus the separate 5,000-fact performance check. Restore took 13,426 ms; profile opening took 1,610, 1,661 and 1,827 ms (median 1,661 ms against the 10,000 ms ceiling). The production build is 239.4 KB initial gzip within the 250 KB budget. Test-signer exclusion, lazy bundle boundaries, page CSP, worker hosting policy and semantic offline/precache checks all passed.

A separate in-memory exercise generated 5,000 genuine signed entries plus eight foundation facts, opened the real core once, then enrolled all 5,008 accepted facts in 40 default batches (39 × 128 plus 16). Repeating after completion was unchanged. Seeding took 10.38 seconds total, with calls taking 187–447 ms on the shared machine. Fixture generation and initial opening were measured separately. This is an in-memory observation without timing thresholds, blob payloads or networking; it does not establish IndexedDB/browser latency or bounded inventory reads. A future caller must yield between batches and wire resumable cancellation before runtime activation. Heap/RSS were not measured.
