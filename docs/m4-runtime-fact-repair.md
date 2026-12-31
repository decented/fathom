# Explicit Runtime fact repair

`ProfileSession.repairFacts({ discloseHeldFactIdsAndTimes: true,
publishMissingFactCiphertext: true })` is a finite, explicit operation. Both
permissions must be own literal true fields, with no extra or symbol fields.
Metadata approval covers held, unpublished and media-blocked IDs, times and
fingerprints. Publication approval separately covers eligible stored fact
ciphertext. Existing comparison and incoming-ciphertext permissions do not grant
publication. An optional second argument names the configured relay by its
place in canonical order; without it the first is used. "Check and repair now"
in the Sync panel (adults only) passes both permissions, for each relay in turn
(spec 05 §6).

Its place in the Runtime ingress lane ([sync lanes](m4-runtime-outbox.md)) is reserved before permission reflection,
observers or provider callbacks. A selected ordinary ProfileSession, accepted
record, actual Core and original canonical relay remain pinned throughout the
operation. Source and target facades fence both captured and newly looked-up
commands before their getters. Passive status reports the ingress lane as `running` without
starting a transport or enabling ordinary automatic sending.

The actual Core engine compares its authorized held cut. The bounded union of
all have-ID deltas remains an untrusted peer absence claim, with at most 256
unique IDs; overflow refuses rather than publishing a truncated prefix. A local
candidate selection retains the original private cut and its event-erasure
signal after normal engine completion. It starts no incoming request and grants
no publication authority. A stale cut cannot be replaced silently with a fresh
inventory. The need-ID side is observed only as a count and does not start a
fetch.

Each candidate independently goes through actual `Core.prepareFactRepair`, using
the original accepted record, queue configuration revision and exact endpoint.
That method supplies the positive queued-fact, source-wire, typed deletion,
membership, device and media checks. Missing queue rows stay absent, and blocked
facts stay blocked. No blob bytes are read. The Runtime sends each eligible
stored ciphertext at most once per operation, with a 16 MiB aggregate payload
ceiling, then uses the original private token for normal Core completion.
Ordinary receipt and retry behavior remains unchanged. Logical cancellation
releases a delivered token but continues to own any already admitted raw work.

Comparison and publication use separate transport attachments under the same
retained origin lease. The actual comparison result and physical settlement,
engine and callbacks drain, and its adapter closes before publication attachment.
Old metadata AUTH cannot gain publication authority. Both phases share one
three-call AUTH bound. Raw Core opening, queue reads, local selection,
preparation, AUTH, sends, receipt transactions, late factories and transport
close stay owned until they settle. A remote stop retires an unfinished local
engine before joining it. First unknown failures retain their exact value,
including false, and hold admission and origin instead of claiming safe reuse.

Typed event erasure retires the selected cut and Runtime before the native
delete dispatch. Cancellation or Source intent cannot release the shared slot
while a raw writer, provider or callback remains pending, even after actual
Worker termination. Receipt storage already admitted before cancellation may
finish; cancellation does not claim rollback. No late completion resurrects an
erased event or queue row. `withHost` only delegates observer installation;
Runtime and the composition root supply the actual lifetime ownership.

Results distinguish selected, prepared and blocked candidates, attempted bytes,
relay outcomes and local receipt outcomes. An observed fresh ACK is distinct
from historical local metadata. Peer-reported agreement and a finished finite
attempt establish neither remote possession nor complete history. No scheduler,
automatic retry, history seeding, media grant, incoming fetch, global 1059
activation or shared-device pool claim follows.

Six native browser cases use actual Root, Core, IndexedDB, KeyStore, Web Locks,
Worker transport and local TLS. A page-only random device key signs AUTH;
Node verifies it and exact stored publication wires. Historical acceptance is
explicitly local fixture metadata. The complete case observes a separate real
publication ACK. Other cases cover typed erasure and a fresh cut, queued Core
opening, preparation, publication AUTH and receipt storage. Direct operation
cancellation precedes Source intent; Source remains blocked until raw work
drains and ordinary access resumes on the same Core. The optional hash-pinned
C++ oracle verifies actual metadata query/response bytes; routine browser runs
retain independent assertions without requiring a compiler.
