# Private page-host fact publication ownership

Actual raw preflight and endpoint cleanup-call ownership is documented in [private Worker startup ownership](m4-worker-startup-ownership.md). The page host has not attached that private channel yet; it is not native thread or network-pool retirement authority.

The next service prerequisite is documented in [private Worker service pool retirement](m4-worker-pool-retirement.md). Its separate service response does not clear this host's private pool latch or join actual page Core work; the draining page observer and Source/Root composition remain gated.

`createSyncWorkerTransport` has a private `beginFactPublication` extension for existing fact inputs. It returns separate logical `result` and actual per-operation `settled` promises. The production browser transport's public return interface and ordinary driver remain unchanged. Neither private nor ordinary Worker publishing permits kind-1059.

The private operation uses the actual existing Worker and its original aggregate-four native pool. Host event admission (four events pool-wide, same event/endpoint exclusive) is shared with ordinary publication across every attached view; finite query and NEG may share the endpoint. Private input never transfers a blob or acquires an upload signer. Admission is reserved before callback-bearing input/configuration inspection, and selected bytes are copied before asynchronous startup. The Worker still independently verifies the signed canonical kind-4460 event and exact configured target.

Physical settlement joins the exact Worker operation terminal, all actual page-host Core AUTH bodies (including superseded bodies), startup and the operation's actual cleanup returns. Worker-side AUTH RPC cancellation cannot retire a Core writer still queued on the page. Ordinary publication also reserves its actual page AUTH body by endpoint after logical cancellation, so a private operation cannot reuse that endpoint early. Ordinary logical result timing remains compatible. Signature/provider getters are followed by current-scope checks before further reflection or reply dispatch.

A logical ACK, cancellation or timeout does not free the private endpoint. A Worker terminal that cannot come because the pool dropped the Worker is not a missing one. After a clean termination (spec 05 §6; hide or offline with a publication in flight is the ordinary case) the Worker and its socket are gone, the publication answers `unavailable` and retires, and the pool goes on. After a failed native termination, or a Worker's own retirement failure (which also poisons the host), its terminal can't be heard either (the owner's ruling of 3 November): a relay's answer already heard stands, otherwise the publication ends `unavailable`, unconfirmed, and retires once its page AUTH has drained, so its slot does not outlive the pool. A resend is safe: `duplicate:` counts as accepted and receipts are per endpoint ([physical ownership](m4-relay-physical-ownership.md) has the trace and what the ruling costs). Actual construction uncertainty and cleanup failure still reject physical settlement, preserve the first exact cause including `false`/`null`, retain admission and poison the host. Known bodies keep draining. Ordinary asynchronous AUTH result rejection after its actual promise ends remains recoverable. Cancellation before a returned factory is invoked does not invent construction uncertainty. Acceptance is checked again against the caller and current host scope after cleanup callbacks.

Startup publishes its shared acquisition before nonce/configuration/timer/factory callbacks. Reentry cannot create a second Worker/pool. Cancelling the last startup owner aborts promptly but observes any actual late factory and handle; another ordinary/private/NEG owner keeps the shared startup. Existing startup, ACK, query and ninety-second host deadlines, event limits, Core token capacities and nonce/timestamp IDs are unchanged.

This prerequisite provides **no pool retirement proof**. A private operation can finish while a ready pooled socket remains open. Once a network-bearing Worker is terminated, a private admission latch remains closed; logical termination cannot authorize a private replacement pool. Ready/configuration/inspection messages cannot clear that latch. Existing public legacy restart behavior remains compatible. A future actual pool/native retirement channel and actual Source/Root/network-lease owner must establish reuse independently.

Construction remains inert. The private interface has no production driver or Source/Root/Runtime attachment, current record/owner-family epoch token authority, receipt application, identity signing or generic kind-1059 path. Actual selected Core/key/configuration/generation composition and fresh current receipt proof remain required. Accepted ancestors/bootstrap, joining/catch-up, deletion and remote completeness remain separate.

Native witnesses use actual Core-created ciphertext, IndexedDB, native Web Locks, the fixed module Worker, actual page-only device keys, production clocks and loopback TLS. The relay verifies genuine Core AUTH signatures and exact EVENT retransmission. Cases prove private settlement waits for actual queued Core work after Worker settlement, and private reuse waits for a cancelled ordinary Core body. Actual envelopes are refused and no receipt is applied. Fixture teardown releases/joins actual Core bodies, closes the actual socket, host and isolated page/context, then joins the browser Worker-close notification; it does not attest to native termination alone or grant Source/Root readiness.

## Ordinary browser cancellation witness — 17 November 2026

An ordinary `send` cancellation resolves its logical outcome before actual page
AUTH has necessarily drained. The endpoint/event pair stays exclusive while
that body remains queued, including across attached views. Resolving a Node
exposed-function promise is not evidence that the page has finished receiving
and retiring its result. The existing admission rule may therefore refuse an
immediate repeat of that same event with a protocol outcome. It must not block
a distinct valid publication from using the healthy worker and socket.

The browser witness now uses another real signed fixture fact for that later
publication. It retains the cancelled outcome, three EVENT frames, one AUTH,
exact canonical wires, one connection, one worker execution and CSP assertions.
A controlled page-body hold reproduced the earlier one-frame/protocol outcome
for same-event reuse and passed with the distinct fact, including after release
of the held body. No production AUTH, admission or retry rule changed, and no
timeout was extended. These are local browser/loopback observations; the original
failed run did not retain its replacement outcome, so its precise schedule is
unproved.

The next two-relay gift-wrap browser file exposed a separate helper lookup
error: `wrapsTo` collects IDs observed on either relay, while
`innerKindToPerson` searched only relay zero. Its final lock collection can
include another wrap that has reached only relay one so far. The helper now
finds the observed event across both relays. Existing all-relay quorum,
connection-role, decryption and lock-before-successor assertions remain intact.
The original failed report is retained; its incomplete two-case file gets no
credit. This is a test lookup correction, with production publication unchanged.
