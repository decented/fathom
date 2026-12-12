# Development job resource limits

The owner approved workload-specific disk limits on 8 November 2026, replacing
the blanket 12 GiB disk gate for resumed family-trial work. This supersedes the
older disk rule in handover notes and frozen execution packets. It changes no
phone permissions, review requirement, signing policy or publication authority.

Run one job at a time with `scripts/resource-run.py`. It takes the existing
shared heavy-work lock before admission and keeps it until retirement. Native
profiles also require the existing shared native-build lock. Locks must already
exist; a misspelled path fails rather than creating a second coordination domain.

| Profile | Free disk to start | Available memory to start | Maximum global net disk decline | Default time limit |
|---|---:|---:|---:|---:|
| `checks`: dependency restore, type/Svelte checks, focused unit checks | 3 GiB | 5 GiB | 1 GiB | 10 min |
| `browser`: one web build and focused browser cases, one worker | 3 GiB | 7.5 GiB | 1 GiB | 20 min |
| `android`: Android assets or Gradle/APK work | 4 GiB | 6 GiB | 2 GiB | 30 min |
| `desktop`: Rust/desktop rebuild with the existing shared target | 10 GiB | 6 GiB | 8 GiB | 60 min |

During every job, keep **2 GiB free disk and 4 GiB available memory**. These
are global available-space readings, not a quota or measurement of the child's
own consumption. Disk is read for the filesystem of the directory the runner is
started in (the checkout) only: growth on another filesystem, such as a separate
`/tmp`, is not counted. Another project's growth can stop this job; the runner stops
only the process group it started. Readings are sampled once per second and do
not guarantee protection against a faster external disk fill. The owner may
free space while a job runs. No other task's files or processes are removed.

The disk allowances are informed by the retained cleanup inventory: dependencies
547 MiB, generated web files/build 29 MiB, Android app build output 137 MiB and
the former shared Rust target about 7.3 GiB. Those are previous retained output
sizes, not peak or cold-cache download measurements. A cold Gradle/Rust build
may need a larger, freshly assessed allowance. Reuse existing caches. Retain
the browser packet's previous 7.5 GiB memory admission and the 4 GiB running
memory floor; the owner's change concerns disk, not reduced memory protection.

Example, with the established lock paths supplied by the coordinating session:

```sh
python3 scripts/resource-run.py --profile checks --lock "$FATHOM_HEAVY_LOCK" -- npm ci --no-audit --no-fund
python3 scripts/resource-run.py --profile checks --lock "$FATHOM_HEAVY_LOCK" -- npm run typecheck
python3 scripts/resource-run.py --profile browser --lock "$FATHOM_HEAVY_LOCK" -- npx playwright test test/e2e/two-adult-resume.spec.ts --project=chromium --workers=1
python3 scripts/resource-run.py --profile android --lock "$FATHOM_HEAVY_LOCK" --native-lock "$FATHOM_NATIVE_LOCK" -- npm run build:android
```

The runner prints JSON admission/start/finish/stop records on stderr. A busy
lock or insufficient admission starts no command and returns 75. Crossing a
running resource limit stops the owned group and returns 75; timeout returns
124. Without a simultaneous resource stop, normal command failure retains its
exit status; the final record always includes the actual `commandExit` too.
Interruptions (SIGTERM, SIGINT, SIGHUP from a closed terminal or coordinating
session, and SIGQUIT) stop the owned group and return the signal-derived exit
code. SIGKILL cannot be handled: a runner killed that way (a tool's hard kill,
the OOM killer) releases its lock while the command, in its own session, may
still run, so the next job can be admitted beside it. The direct child remains
unreaped until group retirement has been requested, preventing PID/group-id
reuse during those signals. Ordinary completion also retires leftover members
of that command's group before releasing locks. The Linux runner is also a
subreaper: orphaned descendants from other process groups/sessions (including
browser children) are adopted, stopped individually and reaped before the
locks release. Only its own unreaped children are signaled, so their PIDs
cannot have been reused by another task. The final record counts adopted
children reaped. This does not own work delegated to a pre-existing daemon;
native jobs must use no-daemon/in-process options or their existing separately
reviewed supervisor.

`--timeout` replaces the profile's time limit, smaller or larger. `--disk-entry-gib` can increase
admission; it cannot lower the profile's disk requirement. Commands are passed
directly after `--`, without a shell. Existing exact-source/tool/phone packets
remain historical and must be rebound for the current source and restored
dependencies; do not disable their identity checks to make them run.

`test/resource-run.test.ts` is a real subprocess control for the handled
interruptions (SIGHUP, SIGQUIT, SIGTERM): the runner, with its resource readings
stubbed, must stop the command and reap it before it exits.

Validation on 8 November: eight real subprocess controls passed for success,
exit-code preservation, disk admission, lock refusal, a stubborn timed-out
leader, ordinary descendant retirement, detached-session retirement and nested
detached descendants. The runner then restored the pinned dependencies and
completed project type/Svelte validation. These checks establish the exercised
runner behavior; they do not prove phone, APK or owner acceptance.

## Full integration checks (12 November 2026)

`npm run check` limits its Vitest stage to two workers. The broad default fan-out
started eleven workers on the shared laptop and a relay page-ceiling case
exceeded its unchanged 30 s limit. That case passed alone in about 12 s; the
entire unchanged suite then passed with two workers (12,028 passed, nine existing
skips). No assertion or per-test timeout changed. `npm test` remains available
for focused runs with an explicit worker count.

Allow an hour for the full check on this shared machine, while retaining the
checks profile's resource floors and shared lock:

```sh
python3 scripts/resource-run.py --profile checks --timeout 3600 --lock "$FATHOM_HEAVY_LOCK" -- npm run check
```

The observed two-worker unit command took 1798.20 s and exited 0. Its 1800 s
resource wrapper reached the timeout boundary during completion and returned
124 with `commandExit: 0`; both are retained in the evidence. This is a full
unit-command pass, not an unqualified successful wrapper invocation. Static
stages passed separately on the same code. That earlier wrapper qualification
remains historical. Future full-check allocations must exceed the observed completion time instead of loosening any
test's timeout.

A fresh full invocation on frozen `5578c69` then passed with wrapper and command
exits 0 in 2289.925 s: 12,033 tests, nine existing skips, all static stages clean.
The browser suite reached the global disk-decline limit after 136 passes; exact
whole-file continuations passed 90 and 82 cases, covering all 304 unique cases
with four deliberate repeats excluded. The original resource stop stays recorded.
Both performance cases and normal three-target builds passed afterwards. The
prepared normal APK and acceptance boundaries are in the trial record (not kept
in this repository).
