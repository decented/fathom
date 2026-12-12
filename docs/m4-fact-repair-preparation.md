# Local preparation for explicit fact repair

`Fathom.prepareFactRepair({ expectedRecord, configurationRevision, endpoint,
eventId, signal? })` prepares one existing queued kind-4460 fact for a configured
canonical relay. This local capability is a prerequisite for repair when a relay
has lost data it previously acknowledged. Ordinary outbox preparation continues
to respect historical acceptance and retry timing. This separate method permits
one explicit attempt without resetting a receipt or changing the saved queue.

The caller supplies only bounded selectors and an optional native AbortSignal.
The accepted record, configuration, endpoint generation, current Core snapshot,
writer, membership and accepted live device binding are checked independently.
Admission is reserved before reflection, callbacks or the lazy helper import.
Every required selector must be an own field; unknown or symbol fields refuse.
Caller mutation after capture cannot retarget the operation.

Preparation uses the actual writer lock and the existing positive fact authority,
canonical stored-wire, typed deletion and media-dependency checks. The fact may
have been authored by another accepted device. Parked, refused, ignored,
unclassified gift-wrap and missing-create facts gain no publication authority.
A missing queue row refuses without seeding history. Unknown media consent stays
blocked even when the fact has a successful receipt. No blob bytes are read.
The local wire ceiling is 1 MiB in UTF-8, within the existing publication bound.

The immutable attempt uses the same private identity-bound token, endpoint lane
and global 64-token capacity as ordinary outbox attempts. Normal completion
rechecks current source and authority and updates only a still-existing queue
row. A copied or consumed token cannot complete work, and late acceptance cannot
resurrect erased data. Receipt metadata remains historical evidence; a repair
failure cannot establish that another device holds the data.

Cancellation retains the preparation admission and actual queued lock/read
promise until they settle. A cancelled caller cannot admit a second preparation
or dispatch a later Store read. Store and method lookups are followed by a fresh
guard before dispatch. If a token was created immediately before retirement,
cleanup releases it before admission reopens. The API returns fixed refusals;
unknown raw failures are reported without dropping falsy values.

This method starts no network, comparison, signing, queue seeding or media
transfer. The separate [Runtime operation](m4-runtime-fact-repair.md) obtains
metadata disclosure and outgoing ciphertext permissions and owns physical
network work through Source handoff. A product approval flow remains separate.
`withHost` delegates a callback; it supplies no such lifetime ownership.
Weekly repair, target changes, valid-pending classification,
history seeding, sent-wrap provenance, blobs and deletion propagation remain
separate work. No complete-history or remote-possession claim follows.

Five browser cases use actual Root, Core, IndexedDB, KeyStore and Web Locks with
a page-only random device key. Historical acceptance is explicitly seeded local
fixture metadata, with no actual relay ACK or network grant. They cover exact
preparation, typed erasure before late completion, cancellation behind a native
writer, cancellation while an actual completed native read's provider promise
is held, and unknown media consent. Worker and socket counts stay zero. The
provider case distinguishes completed native I/O from the still-owned promise.
