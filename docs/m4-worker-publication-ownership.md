# Private Worker fact publication ownership

The [private page-host prerequisite](m4-worker-host-publication-ownership.md) consumes these operation channels and independently joins actual page Core AUTH bodies. It adds no production driver/Source/Root/private kind-1059 attachment or pool-retirement proof; private replacement-pool admission stays closed after network-bearing Worker termination.

The ciphertext Worker service accepts the private, closed `publish-owned` message for the same verified canonical kind-4460 facts and configured endpoints as ordinary `publish`. It dispatches through the actual binding's `beginSend` operation in the existing aggregate four-connection pool. A missing owned method never falls back to logical `send`. Neither route permits kind-1059 publication.

The private response channels are separate:

- `publication-result` reports the logical outcome once and revokes AUTH before cancellation callbacks.
- `publication-settled` reports the actual binding operation's physical terminal. Until then the service retains its event and endpoint admission, including after acceptance or cancellation.
- `publication-retirement-failed` reports bounded physical uncertainty, without serializing arbitrary cleanup causes. Failure retains admission; a late result cannot turn it into positive settlement.

Admission precedes callback-bearing owned-method lookup and construction. Cancellation during lookup prevents dispatch. A handle returned after reentrant cancellation is adopted and observed. Factory throws and missing terminals remain uncertain. Pre-dispatch refusal or a missing method can finish without physical work. Scope/build/instance/request checks, exact fact verification, canonical wire bytes and original capacities remain in force. Ordinary `publish`, query, NEG and upload behavior is preserved.

If both channels are already ready at construction, the logical result is observed first. The known physical terminal is still observed if reading the result fails; that failure remains uncertain. A ready valid result is never replaced merely because physical completion is also ready.

This private channel is a transport prerequisite. The production page host does not issue `publish-owned` or consume its responses yet. A Worker operation terminal covers its actual relay machine and Worker-side AUTH RPC; it does **not** retire the actual page-host Core AUTH/key/writer body, pooled ready socket, native Worker, Source generation, network lease or Root admission. In particular, Worker cancellation can finish its RPC while actual Core AUTH remains queued behind a page Web Lock. A future host must independently join that actual Core body with operation and pool/native retirement before releasing its ownership. Logical shutdown/termination and this inspection evidence cannot supply that proof.

Native fixtures exercise the real fixed module Worker, response CSP, loopback TLS, actual Core-created ciphertext, IndexedDB, Web Locks and page-only keys. They prove success and socket reuse, reject an actual Core-created kind-1059 envelope, and witness Worker settlement while actual page Core AUTH is still queued. No receipt is applied. Teardown closes the actual relay socket, terminates the Worker, ends the isolated page and joins the browser Worker-close notification. That joint teardown observation does not attest to pool retirement or termination alone, and no pool-retirement IPC channel is supplied.

Current-head record/owner-family epoch capabilities, identity-role publication, private Source/Runtime/Root attachment, accepted ancestors/bootstrap, joining/catch-up and deletion remain separate and gated. No production network capability, signer fallback, deadline extension, extra socket pool or public kind-1059 authority is introduced.
