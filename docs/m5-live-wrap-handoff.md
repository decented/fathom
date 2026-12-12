# Live delivery retry handoff

A local concurrency control reproduced a missed-change race in the live sync
lane. A received device envelope can return a held or transient refusal after
new family data has already arrived. If that was its first verdict, the earlier
change notification saw no pending item. The old shared snapshot marker could
also let another envelope's newer verdict hide the older one. The envelope then
waited for another state change instead of being tried against the state already
available.

The candidate correction records an opaque snapshot token per pending envelope.
Tokens are associated with snapshots through a WeakMap; the pending queue does
not retain old private snapshots. A retryable verdict that used an older token
requests the existing serialized retry loop after registration. The loop selects
only envelopes not yet judged against the current snapshot. Updating that token
before an existing pending attempt also prevents a thrown receiver error from
spinning on the same state. A later state change can still retry it.

The 256-envelope pending limit, eight-attempt limit per record/config/key basis,
bounded retry rounds, routing order and current-Core/close guards remain. Each
attempt goes through the same real receiver and latest-record authorization
checks. No timer, readiness wait, protocol, persisted schema, publication policy,
signer grant or family-chain validation is changed.

## Evidence and limits

The first two controlled-verdict tests failed on the original implementation:
the expected second call never occurred. A separate overlap control failed when
one envelope's newer verdict hid the other's old one. Unchanged-state and retired
lane controls passed. A genuine signed-record control also failed at the missing
second receiver call: the real receiver first returned `held: missing-record`
for a correctly addressed future farewell; its genuine signed predecessor was
then admitted through the public Core API before the first held verdict reached
the lane. The receiver's result was preserved; only its handoff was gated.

With the candidate, all 44 live-lane cases passed. Adding the error/no-spin guard
then gave 157 passing cases across live sync, live poison handling, outbox,
wrap routing and record-envelope validation. The final run on the corrected test
assertion again passed all 157 cases (including 45 live-lane cases), plus scrub,
globals, purity and literal checks. All three type projects passed. Two Svelte
attempts were stopped by the unchanged 4 GiB memory floor and returned no Svelte
result. A five-minute capacity window then expired without starting its queued
Svelte/browser workload; observed available memory remained below the browser
profile's 7.5 GiB admission requirement. A later Svelte run completed in 49.0
seconds with zero errors and warnings on the unchanged runtime source. The
later seven-case browser run passed damaged-backup handling, declined/accepted
guardian confirmation during restore, and guardian-issued child setup with
child/adult content boundaries over fixture relays. It then stopped at the
memory floor after 115.1 seconds, before the original farewell, fresh join and
two resume cases reported results. The 1,727-file source comparison was unchanged.
Those four cases were incomplete in that run; no stopped check is counted as passed.
The later completed results below supersede that pending status.

The genuine witness exercises the live lane, real cryptography and real Core
receiver over a controlled transport. It supplies the predecessor through
`setFamily`, not a relay. It does not prove full Runtime startup, a Worker,
publication/delivery of predecessor carriers, native phones or the cause of the
historical hosted/local farewell failure. Earlier failed forensic companions
remain failed and are not replaced by this narrower control. A predecessor that
never arrives is still a separate publication scenario; the later passing
[unsent predecessor control](m5-record-predecessor-control.md) characterizes
that condition without changing the publication policy.

Independent review approved revision `d4c6849` for the live retry correction
and its documentation on 8 November. The review inspected code and retained
evidence; it reran no tests because its 5 GiB admission was refused at 2.15 GiB
available memory. It did not cover the predecessor gap (unrepaired then; repaired later by `b8d11a5`), the remaining
four browser cases or physical/family acceptance. The runtime stays unchanged
after that review, and the branch stays off main until owner trials. (10 November 2026: the trial line, this correction
included, is now on code `main` at `8a21806`; owner trials are still owed.) The previously built diagnostic APK from
`7ed43d5` does **not** include this later correction. The subsequent build-only
candidate below includes it; no installation or physical result is claimed here. The original browser farewell test, its assertions and
timing limits are unchanged. Pixel remains untouched during its owner's
24-hour unplugged test, with reconnection planned for 20:00 on 8 November.


## Refreshed build-only Android candidate

Exact source `6fec5a4ea2c602da62f148e2691df2133608caf6`, source-manifest SHA256
`e19f841953933b182c3560be54bf16ba6480b27c31c625d11410d87003450171`, produced
`fathom-6fec5a4-join-and-live-retry-real-adapter-BUILD-ONLY.apk` on 8 November.
Its SHA256 is
`594b6b36cf2f4efd8cd8dc5cea17c1be9ae2c6e83e6c9eb4f74e1d4ccb64aaaa`
and its size is 5,466,751 bytes. Package `org.fathom.trial.fathomfixture`, label
Fathom (Signet fixture), version code 1 and certificate D9 match the existing
TEST lineage recorded in the trial record (not kept in this repository). It uses
real Android/signer adapters, default shipped relays and the bounded Join trace.

All 168 freshly executed JVM cases in ten suites passed; Gradle reported 82
actionable tasks, 22 executed and 60 up-to-date. Package/certificate, binary and
merged manifests, compiled canonical-first signer pins and all 473 packaged
public assets were checked. The actual APK hash was independently read back.
Initial JavaScript was 238.2 KB gzipped across 104 files, below the unchanged
250 KB limit, with no test-signer code. Source remained exact; ordinary APK
outputs and owner-input absence checks were preserved. The monitored build took
150.2 seconds, retired its owned processes and released all three build locks.

This APK includes the live retry correction and diagnostics, but still has the
unsent-predecessor gap characterized separately. It has not been installed or
accepted for family use. Independent review has cleared the concurrency correction and docs only. The
remaining browser cases have subsequently passed as recorded below. Physical
join/sync, child/recovery and owner trials remain pending. Pixel was untouched throughout its unplugged test.


## Independent review follow-up

There were no blocking findings. The predecessor characterization now has a
`KNOWN-GAP` test-name prefix so its green result is visibly evidence of an
unrepaired condition. Its assertions and fixture timing are unchanged. Three
consecutive fresh test-process runs passed on those exact bytes, with one worker,
zero retries and no source changes; the supervised job finished with exit zero
in 32.0 seconds. This adds bounded repeatability evidence, not a general
stability guarantee. The two existing fixture turn-count drains remain disclosed.
The approved runtime and router bytes remain identical to `d4c6849`.

The review's three informational observations describe pre-existing behavior
and are not verified defects: fresh redelivery can bypass the pending-attempt
count, thrown receiver errors do not increment it, and the retry basis omits
device bindings. They need separate reproductions before any product change.


## Completed remaining browser checks — 8 November afternoon

On unchanged approved runtime source at `b3ebcd6`, the original farewell case
passed (22.4 s), followed by restart/Continue at `joinFound` (45.1 s) and
`joinWaiting` (45.8 s). Both restart cases read actual shared project content
in both directions. That job then stopped at the memory floor after 164.1 s;
its three list-reporter passes and interruption retain their separate outcomes.

A new fresh-join-only run then passed (48.8 s case, 131.2 s Playwright duration;
132.2 s supervised job). Its structured report has one expected result, no
unexpected/flaky/skipped results and no runner errors. Both runs retained all
1,727 source-file hashes. The original test bodies, assertions and timing limits
were unchanged; one worker and zero retries were used. All four previously
incomplete cases now have completed passes across these two jobs.

The fresh run retained a 1,945-byte diagnostic attachment, SHA256
`3af175b18f2911324d18bb37febf3b30b1a183a292bad709dc99190c50aacae3`:
`COMPLETE_TERMINAL_METADATA`, one invocation, 15 ordered rows ending in handler
finally, no handler error or faults, diagnosis `NONE`. This is bounded browser
metadata, not native cause or durable business-success proof by itself.

Afterwards, real Android assets were restored with the test signer and Join
trace disabled. Build, sync-worker/notice checks, normal bundle checks and size
passed: 238.2 KB initial JavaScript across 104 files under the unchanged 250 KB
limit. The supervised job completed in 90.2 s with source unchanged. No APK was
rebuilt in that restoration; the separately verified 6fec5a4 diagnostic APK is
unchanged. All owned jobs finished and their processes/locks were retired.

These results left the unsent-predecessor gap unrepaired at that point and the historical
intermittent cause unestablished. (Later: the gap is repaired in this tree by the farewell
proof-history branch, `b8d11a5`, approved 9 November; see
[farewell proof history](m5-farewell-history.md). Physical-phone proof of the repair is still owed.) Physical phone proof and owner acceptance
remain separate. Pixel was not queried, woken, connected to or given input.
