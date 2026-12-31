# Optional Join diagnostics

`VITE_FATHOM_JOIN_TRACE=1` enables a bounded in-page diagnostic for an invited
guardian's Join submission. It is off by default and adds no persistent log,
network request, UI control, retry, timeout or signer permission. Normal family
builds leave this flag unset. An enabled engineering APK is not family acceptance.

The flag is read from the build's environment only: `vite.config.ts` pins it,
as it pins the test signer, so a `.env` file cannot turn it on (`.env*` files
are git-ignored). The build marker records it (`"joinTrace"` in
`.fathom-build.json`). `npm run check:bundle` (and so `check:build`,
`desktop:web` and `build:android`) fails a build with it on unless
`FATHOM_TEST_BUILD=1` says the build is a test build that is never released,
and an Android release (`assembleRelease`, `bundleRelease`) and a desktop release
(`src-tauri/build_marker.rs`) refuse it whatever the npm side was told. An engineering APK with the diagnostics on is therefore
built with `FATHOM_TEST_BUILD=1 VITE_FATHOM_JOIN_TRACE=1 npm run build:android`
and a non-release Gradle build type (debug or `fathomFixture`).

The existing Join handler creates one capture per component generation. After
its unchanged admission guard accepts a submission, it records entry/return
around the existing host callback, module import, public profile read, sealed
answers write, progress compare-and-set and setup refresh. It records the
existing retry call's return, and the existing handler's error/finally outcome.
`chooseJoin` takes an optional synchronous `JoinStageSink`; callers without one
retain the original call. Diagnostic publication failures cannot throw through
`noteJoinStage` into the business operation.

The event name is `fathom-join-stage-v1`. Its in-memory owner object binds a
consumer to one component; it is never serialized. Messages contain only fixed
ASCII stage/status names, sequence/count fields, terminal/retirement booleans
and fixed fault codes under `FATHOM_JOIN_STAGE_V1`. No identity, profile/device
identifier, invitation, answer, ciphertext, key, signer request or error text
is included. The capture admits at most 40 total row/state publication attempts
and 8,192 UTF-8 bytes, reserving room for bounded retirement metadata. It admits
one invocation and has no reset/rearm route. A second invocation, invalid input,
overflow, late activity, sink failure or premature retirement taints diagnosis.

The browser fixture's collector is separately opt-in through
`FATHOM_JOIN_TRACE_COLLECT=1`. It attaches only to device `B` in the existing
two-device harness, binds the owner/document and verifies a closed schema
before serializing a bounded test attachment. Collect with a reporter that
retains attachments. The ordinary test body, assertions and timing limits stay
unchanged. The collector is test code, not an APK asset.

A successful fresh-join calibration on 8 November retained one 1,945-byte
attachment with 15 ordered rows through `HANDLER FINALLY`, no handler error
and no source/collector faults. Both separate browser restart cases passed,
as did all project type checks, Svelte validation and 21 focused join unit
tests. The six diagnostic source files still match the earlier independently
reviewed bytes. These are local browser/stand-in results.

`COMPLETE_TERMINAL_METADATA` describes the capture, not business completion or
storage durability. A recorded return says that an await returned, not that
its result was accepted. Missing/tainted/truncated/retired capture is unknown;
it cannot establish a stuck operation or a signer fault. The projection's
diagnosis remains `NONE`. The original phone wait cannot be reconstructed from
a later capture. Native diagnosis needs the exact enabled APK, fresh phone
coordination and a collector attached before the newly admitted operation.
Preserve the saved profile, invitation and grants; a busy form is not permission
to submit Join again.

## Phone finding, 9 November 2026

A physical Pixel 8 run of the APK built from `b8d11a5` reached the saved join
at `joinFound` on `/setup/invited`. The Join capture stopped at
`ANSWERS_WRITE ENTER`: `chooseJoin`'s answers write was queued for the key store
and never reached. The page was busy before Join was pressed. Its CPU profile
was dominated by the setup refresh's registry reads (`refreshSetups`,
`readUnfinished`, the `profiles` `getAll`) and key-store host calls. About
350,000 Web Lock requests were pending on the profile's Android vault lock and
growing by about 450 a second from the moment the screen opened; the JavaScript
heap was 1.28 GB. A completed profile on the other phone, with the same APK, had
no pending locks. These are physical-device observations of one TEST profile.

Cause, from reading the source: the join screen's refresh effect followed the
whole shell snapshot. The refresh writes a new snapshot, so the effect ran again
after every refresh, without end. The managing guardian's name was also read
from the key store on every refresh, because the focused setup is a new object
each time. The Android key store holds the vault Web Lock across each native
load/commit, so its queue drains far more slowly than the loop fills it, and the
Join press's answers write waited behind that backlog.

The fix (`10ccb74`, `ui/setup/JoinStep.svelte`): the refresh follows only a new
session state object (the controller still refreshes on every state change while
a setup is unfinished), the name is read once per joined profile at the question
(again only for a new session), and the My Signet button is also shown at the
join question. The same audit checked the other effects that read the shell
snapshot (family dialogs, devices, storage, Today, calendar, setup layout and
the other setup steps): they re-run per snapshot but make reads that write no
snapshot, so none feeds itself.

A later review (R8-03) found that those effects, though they feed nothing,
re-run their key-store reads on every snapshot, and that the add-guardian flow
in the family host was registered again as soon as it was refused, so the
scheduler ran it again at once (R8-01; spec 03 §3: a refusal is retried only
when the person asks). The refused flow now stays as it is until a press (the
Add a guardian screen shows the refusal with Try again beside Cancel, through
`FlowStatus`; a run of a registration a later press replaced, ending later,
leaves the newer registration's mark alone), and
the family dialogs, devices, storage and local-state effects and the shell's
blob watcher follow a `$derived` part of the snapshot (the session state, the
session, the signer state, the profile list) as the join screen does;
`ui/settings/effect-deps.test.ts` requires that no effect in those files names
`shell.snap`. This is checked by source text and unit tests; no browser or phone
run has measured the key-store reads.

Regression (`27bf3ba`): `test/e2e/join-screen-quiet.spec.ts` counts the
device registry's `profiles` reads and key-store Web Lock requests over five
quiet seconds on the join question, at first arrival and after a document
restart, bounded at 20 each, then presses Join once and requires `joinWaiting`.
It uses real IndexedDB with local relay/signer stand-ins; it does not model the
Android key store, its native lock hold or phone timings. A server-render case
in `ui/setup/join-step.test.ts` requires the My Signet button at the question; on
the unfixed source it failed with `AssertionError: expected [ 'Join', 'Not now' ]
to include 'Open My Signet'` and passes with the fix. The fixed source passed 403
focused unit tests, type checks, Svelte validation and the hygiene scripts.
**The browser regression has not yet run, red or green, and the existing
two-adult join browser specs have not been re-run on the fix:** every browser
attempt on 9 November was refused admission for memory held by other work.
The fix awaits independent review. No corrected APK has been built or
installed, and nothing here shows the phone's join completing.

**Update, 10 November 2026.** The 9 November statements just above are
superseded as follows; they stay as the record of that day.

- Both commits are on code `main` (`8a21806` contains them).
- Hosted CI passed on `2cc3421` in all four jobs; its browser job ran
  `join-screen-quiet.spec.ts` green (HOSTED). The red run, the regression on the
  unfixed source, has still not been executed; the only observed red is the
  server-render case above.
- An independent review of `10ccb74` and `27bf3ba` on 10 November found that
  both named triggers end: the refresh follows only a new session-state object,
  and the name is read once per joined profile. It found no lost update: the
  15-second check-again refreshes in every waiting state, and the controller
  still refreshes on each session-state change while a setup is unfinished.
  By reading, the unfixed self-feed would exceed the `profiles` bound in a
  browser, so the test should go red without the fix. Notes: that red run is
  unobserved, and a failed read of the managing guardian's name is not retried
  until a new session, so the screen keeps the generic question.
- A `fathomFixture` test APK with the Join trace, built from `8a21806`, was
  installed with `install -r` on both TEST phones. On the Pixel the retained
  join resumed at the join question and stayed quiet for 4.5 minutes (0 pending
  Web Locks, heap flat at 10 MB). One Join press at 20:03:58 ran all 15 trace
  stages with no faults; the answers write took 103 ms (PHONE, OBSERVED, one
  TEST profile). The join is submitted, not complete: the managing guardian's
  confirmation did not appear on the 8T and is under diagnosis. The record is
  a record of an independent review in November 2026 (not kept in this
  repository).
- No APK is accepted for family use; real-signer and owner acceptance are still
  owed.
