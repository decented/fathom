# Core candidate query selection

`FiniteFactReceive.select(ids)` narrows an existing finite Core operation to
untrusted candidate fact IDs. It requires a successfully captured, still-live
private inventory generation. It does not capture a fresh cut or grant transport,
metadata disclosure, payload fetch, media consent, publication, retry or complete
history. A later Runtime operation must obtain its own explicit policy.

Admission is reserved before caller input or policy callbacks. The selector owns
an array of 1–256 lowercase hex64 IDs, bounds length before deduplication, reads
own indices once without invoking a caller iterator, and brackets reflection and
getters with private currentness checks. The copied sorted IDs are intersected
with any existing original-ID filter. Empty or malformed input never becomes an
unfiltered request. No raw Store membership lookup removes candidates, including
known but unreadable private facts.

A ready result returns one frozen local operation with `query`, native `signal`,
`settled`, `ingest(wire)` and `cancel()`. The query preserves the actual original
endpoint, kind4460, authors, tiers, time and original-ID constraints, adding the
candidate-ID conjunction. Its limit is the remaining original finite ingress
budget; attempts and bytes remain shared across selections. The full request
must fit the existing query-byte bound. Ingress independently enforces selected
IDs even when a relay ignores its filter, and retains ordinary signature/schema,
readership, child-epoch, barriers and receive-pipeline verification.

Inventory, reconciliation, ordinary ingress and another selection share the
same private holder. Cancellation, keys/record/policy retirement and event erasure
invalidate child intent before callbacks. Event erasure binds the exact private
generation and retires a selection before native writes, independently of the
parent inbound capability; equal-hex blob barriers have a different purpose.
Normal engine completion leaves the captured inventory generation available.
Old child methods cannot adopt a later fresh generation.

The selector owns actual scheduled startup and every admitted Core ingress until
its queued lock and native reads/writes drain. Logical abort is not settlement.
Child cancellation and metadata erasure do not cancel parent inbound authority;
genuine parent policy or budget retirement still applies globally. Private
retirement flags dominate public signal modifications, and the work signal used
by Core is separate from the public observation signal.

Validation uses actual writable Core, signed stored facts, ordinary ingress and
native IDB/Web Locks. Local Core query selection establishes no network or
Runtime caller; those composition proofs and operation permissions are separate.

Native local evidence exercises three actual browser Root/Core/KeyStore/IndexedDB/Web Locks cases: selected versus unsolicited signed ingress, child retirement before native event erasure with a distinct fresh generation, and real queued ingress held busy after child cancellation until the Web Lock drains. No Worker or socket is created, and no Runtime fetch or Source-handoff claim is established by these local cases. Ordinary receive may retain a signed unusable ciphertext in its parked state; admission counts do not prove model acceptance.
