# Unsent family-record predecessor control

`runtime-record-predecessor.test.ts` characterizes a separate availability gap
from the [live verdict handoff race](m5-live-wrap-handoff.md). The passing
control uses two real Core/Runtime sessions, real signatures and encryption,
ordinary saved family facts, actual record-envelope staging and the application's
storage-switch flow. Each session has its own registry and local exchange, so
local profile sharing cannot supply the deliberately withheld predecessor.

The sender first saves and stages an intermediate mode-2 record R without
sending it. It then switches to mode 1 through the normal storage flow, which
saves the next signed record F and its sealed old-relay note. The real generic
outbox planner selects F's family fact for the old relay and marks R's fact
`device-only-mode`. The real wrap capability refuses R's envelope as
`superseded`; retirement removes its queue row while retaining its ciphertext.

The recipient, still at the earlier trusted head, receives F's genuine envelope
and returns `held: missing-record`. Supplying the withheld genuine R envelope
advances it; the same F envelope then advances it to mode 1. The controlled
transport may accept F's latest fact; its recorded sends include neither R carrier.
This demonstrates that retrying F alone cannot supply an absent chain version.

This is a controlled Core/Runtime integration result, not a Worker, actual relay,
physical phone or historical browser-cause proof. Publication is initially
stopped to construct the backlog. The fixture's receiving storage is isolated;
its signer and transport are stand-ins. Earlier fixture attempts lacked the
ordinary family-item create, signer connection or independent local exchange,
or assumed no farewell transport would run. Those failed outcomes remain
failed fixture results, not production regression evidence. The control's
configuration refresh is drained explicitly; no wait, assertion, timeout or
readiness condition was added to the original browser farewell test.

Source inspection also distinguishes the existing guardian-chain producer:
`guardian-chain.ts` targets guardians with no listed device, and requires mode 2.
It therefore does not cover this already-listed lagging recipient or stage
history after F has switched to mode 1. This inspection is not a full transport
or fallback-path proof.

The baseline control changed no publication or authorization policy. A repair must reconcile
required accepted-chain delivery with current sender/recipient authorization,
bounded staging and the limited mode-1 farewell data contract. Historical
creation evidence alone cannot become current permission. The control supplies
a concrete case for that contract and independent review; it does not close the
historical sync failure or make an APK family-ready.

Validation of the final control: one case passed, including the held/positive
contrast, followed by a separate passing test-project TypeScript check and all
four source hygiene stages. Several earlier combined runs stopped at the
agreed memory floor; none is counted as a completed type or broader test gate.
The subsequent broader recovery/child run passed all 51 application-backup
cases, while five other suites failed to load missing generated temporary
modules. That is a runner failure, not a failed recovery assertion; its cause
is unproved. Those five suites then passed all 110 cases using an owned temporary
directory, with their source and assertions unchanged. Across the two runs,
161 recovery/child cases passed in six files; the earlier load failures remain
recorded as failures of their run. These are local stand-in results, not native
recovery or child-phone acceptance.

A later Svelte check also passed with zero errors and warnings (49.0 seconds).

The later browser run passed damaged-backup handling, declined/accepted guardian
confirmation during restore, and child setup/content boundaries over fixture
relays before a memory-floor stop interrupted the remaining cases. A refreshed
real-adapter Android APK from 6fec5a4 also built and passed all 168 fresh JVM
cases plus artifact checks. Neither result repairs this predecessor gap or
establishes physical family-trial acceptance.


The independent review approved the live retry correction and its docs at
`d4c6849`, excluding repair of this gap. Its two low observations on this
characterization were addressed by a `KNOWN-GAP` display-name prefix and three
consecutive passing fresh-process runs (zero retries, unchanged assertions and
fixture drains). The final supervised repeat job exited zero in 32.0 seconds.
These three observed passes strengthen bounded repeatability only; they do not
prove general stability or a publication repair. The approved runtime is unchanged.


The original farewell, fresh adult join and both restart/Continue browser cases
have now passed on the unchanged approved runtime, across two later runs with
the interrupted run retained separately. The farewell case does not deliberately
construct this control's unsent predecessor. At that approved baseline the controlled gap remained unrepaired under the
final-version-only contract. The later owner decision and separate repair branch
are recorded below.


## Approved repair in development

The owner approved carrying the necessary accepted predecessor settings proofs within the existing farewell recipients, relays and 30-day window on 8 November. The separate proof-history branch implements a dedicated origin and publication purpose; the superseded p1 record-fanout origin remains refused. See [the contract and implementation](m5-farewell-history.md). Its new integration regression actually dispatches a fresh proof through the publisher to an isolated recipient, rather than manually supplying the old unsendable envelope. The baseline first failed at the required-predecessor-dispatch assertion, and the first development run of the repair passed it. Expanded validation and independent review remain pending. (Later: an independent re-review approved the corrected source `b8d11a5` on 9 November, and on 10 November it is merged into code `main`; see [the farewell-history record](m5-farewell-history.md).) The historical browser failure's cause and phone acceptance remain unproved.


On the repair branch, the component control is named for the head-only p1 origin rather than KNOWN-GAP, since a separate proof purpose now supplies the prerequisite. A broader run exposed a remaining fixture race: F's actual accepting receipt could arrive before the planner assertion. Both controls now hold the stand-in acknowledgement until after measuring the planner. Three later fresh-process runs of each control passed without retries. The original browser flow, assertions and deadlines remain unchanged. This supersedes the earlier fixture timing assumption, while preserving all failed and interrupted receipts.


The separate repair now has a passing genuine publication regression, all 28 final
history-authorization cases, a passing unchanged original browser farewell case,
normal production-web checks and a verified build-only Android APK from 9d8d4be.
The exact artifact and distinct evidence classes are recorded in
[m5-farewell-history.md](m5-farewell-history.md). Independent review requested M1
changes to clear retired proof/marker pairs together. The correction at b8d11a5
has genuine failing-then-passing sender, recipient and imported-copy regressions,
189 passing focused cases, type/hygiene checks, the unchanged browser farewell
pass and a separate verified real-adapter APK with 168 fresh JVM cases. Independent
re-review approved b8d11a5 on 9 November; physical-phone proof and owner/family acceptance remain owed. This does not establish the cause
of the historical intermittent browser failure.
