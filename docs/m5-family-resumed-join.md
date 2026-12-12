# Resuming a private family invitation

The invited adult's existing setup, identity, device key and sealed invitation
are retained when Fathom closes. Reopening from the ordinary launch screen
shows the unfinished setup. Continue opens its saved step:

- At `joinFound`, show the managing guardian's invitation and style choices.
  The person chooses a style and presses Join once.
- At `joinWaiting`, show the existing wait for the managing guardian. Continue
  does not ask the person to sign in or submit Join again.
- After the managing guardian admits the vault and lists the new device,
  finish that same profile and exchange the adults' explicitly shared data.

These are existing requirements (spec 01 §4 and §6), not a new retry policy.
A busy form does not establish whether a previous operation failed. Preserve
the existing invitation, profiles and signer grants while investigating it.

`test/e2e/two-adult-resume.spec.ts` adds two independent browser cases. Each
creates a family through ordinary UI with local relay and signer stand-ins,
then restarts the invited adult's document at one of the saved states above.
It reaches Continue through the unfinished picker at `/`, checks the original
public profile/identity/device metadata with a read-only registry transaction,
and completes the existing two guardian confirmations. Finally each adult
creates a shared project and the other reads its actual title on the project
detail screen, without an edit link. This checks readable receipt rather than
inferring sync from a relay publication or a zero waiting-for-keys count.

The original fresh invitation case in `test/e2e/two-adult.spec.ts` is unchanged
by this addition. The new cases use the same 600-second case limit and existing
120/180/240-second join waits. A failed wait fails the case; it never submits
Join a second time. Each case closes its contexts and local relays.

## Validation status, 7 November evening

The new file passes Node's TypeScript syntax check and Git's whitespace check.
Its Playwright execution and project type validation are **not run**. The
session-close cleanup removed dependencies and generated output; these must
be restored before validation. The inherited six diagnostic files are retained
byte-for-byte. The old execution packet's complete source and compiler inode
bindings are stale after cleanup and these additions: prepare fresh bindings
before using it, rather than disabling its checks.

On 8 November the owner replaced the blanket disk gate with
[workload-specific limits](resource-limits.md): checks/browser jobs start at
3 GiB disk, Android at 4 GiB, and all keep a 2 GiB running disk reserve. The
4 GiB available-memory running floor and 7.5 GiB browser memory admission
remain. Use the established heavy-work lock, one Playwright worker and bounded
jobs. Do not remove another task's files or stop its processes to make capacity.

These tests are preparation for diagnosis, not a fix or a reproduction result.
They do not simulate Android process death, native Keystore persistence,
NIP-55 callbacks or the physical phone's unfinished Join. The current APK
remains the previously installed build; no phone input or replacement follows
from this source addition. Independent review and exact-APK phone proof remain
required before family onboarding.

On 8 November, dependencies were restored under the new workload-specific
runner. All three project type checks passed, and Svelte validation reported
zero errors and zero warnings on the current source including the inherited
diagnostics and new restart cases.

The original fresh-join browser case passed in 57.1 seconds overall, then both
new restart cases passed in one 101-second run (43.7 and 45.0 seconds per case).
Both read actual shared project titles on the other adult's device in both
directions. One worker, the unchanged 600-second case limits and local
signer/relay stand-ins were used.

The original case was repeated once with structured reporting to retain the
diagnostic attachment omitted by the first reporter. It passed again in 48.8
seconds overall. Its 1,945-byte attachment normalizes to
`COMPLETE_TERMINAL_METADATA`: one invocation, 15 ordered stage rows ending in
`HANDLER FINALLY`, no handler error and no source/collector faults. The attached
projection's diagnosis is `NONE`. All 1,723 source files retained the same
hashes throughout these browser runs. The runner completed each job with exit
zero, retired its owned process group and reaped five adopted children.

This establishes browser continuation and the exercised diagnostic capture,
not a reproduction or fix of the native phone wait. No APK was built or phone
used in these checks. Physical joining/sync, guardian-issued child setup,
disposable-family recovery and owner acceptance remain outstanding.
