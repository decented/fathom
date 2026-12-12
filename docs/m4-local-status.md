# M4 local Storage and Sync status

This slice follows the [relay transport foundation](m4-relay-transport.md). Storage and Sync display the current accepted configuration and local queue metadata. Viewing these screens or refreshing their status does not construct the transport, probe servers, request signatures, reset retries or change a signed record.

Storage shows mode 1, configured mode-2 relay/media addresses, or an unsupported mode-3 backend. The lightweight endpoint codec groups canonical aliases without changing meaningful relay paths or query bytes. Invalid configured addresses remain visible as text. Management and handover messages come from the accepted family record; the managing guardian (or the adult of a family of one) changes the storage mode from this screen ([storage mode switch](m4-storage-mode.md)).

Sync distinguishes local event/blob totals, current-target quorum, all-target acceptance and refusals. These are historical receipts, not publication authority or evidence that the whole profile has finished syncing. Blocker counts can overlap receipt counts. Positive source, media and erasure-barrier decisions come from the trusted outbox reader. A media server address never supplies public-upload consent.

Since M4 task 4a, Sync → **Network sync** (`ui/settings/SyncNetwork.svelte`) is read-only status of the [sync lanes](m4-runtime-outbox.md) with two buttons: **Sync now** (`requestOutbox()`: clears a stop and nudges the standing lanes) and **Stop sending** (`stopOutbox()`: holds only the publish lane; enabled whenever publishing is on, whatever ingress or media are doing). The status line says what this tab holds or waits for (running, waiting for visible/online/writer or earlier work, busy only when another tab or profile holds the lock, stopping, held, stopped, read-only tab), plus lines for ingress and media work running or queued. Each configured server shows "In use while sync runs" or "Not in use right now" (no per-socket claim) and its saved receipt counts. "Last sync" is the last time a server accepted something from this open profile (or "No server has accepted anything since this profile was opened"). The media consent review stays: it is the human decision of 05 §1. The per-operation Settings controls (send, receive, compare, missing changes, repair, saved changes, per-file media repair) were removed: these operations run from the lanes.

The header's scheduler-only status also uses explicit local wording: "Up to date on this device" or "Working on this device". Local task idleness cannot establish remote synchronization.

The app owns a lazy status reader. It reads only for an observer or an explicit local refresh, coalesces commit notifications into one pending pair of reads per actual session facade and one trailing refresh, and discards obsolete results after hide, lock, profile switch or facade replacement. A stalled pair remains reserved across repeated hide/show or observer replacement, so those cycles cannot stack work behind a blocked storage operation; a new facade can proceed independently. Observer callbacks cannot deliver old ready metadata after a reentrant close or hide. The reader uses the actual plain `lastBatchAt` housekeeping value for the existing batch-cadence projection. Components receive aggregate metadata and generation identifiers, without per-item event/blob IDs, ciphertext, preparation tokens or Store/KeyStore capabilities. Profile identity guards hide the previous private queue before component effect cleanup.

Server addresses and refusal notes render as escaped text, with control/directional characters made visible and long values wrapped. Refusal summaries retain at most eight distinct notes per endpoint, each limited to 240 characters. No external links or connection probes are added.

## Remaining activation work

Catch-up, the live subscription and the repair cadence (M4 task 4b), identity-wrap fan-out and deletion propagation remain M4 gates.

## Validation

Independent reviews approved the pure projections, reader/runtime lifecycle and UI ownership/escaping. The full check passed 169 unit files / 3,035 tests and zero Svelte errors or warnings. All 58 browser flows passed, including mode-2 light/dark accessibility, inert local refresh, bounded escaped refusal notes, real phone Settings navigation/long-address wrapping, unsupported mode 3, recent batch timing and child menu/cold-route restrictions. Phone screenshots were inspected.

The separate 5,000-fact performance scenario passed: restore took 14,728 ms; unlock-to-rendered-Today runs were 1,762, 1,690 and 1,773 ms (median 1,762 ms against the 10,000 ms ceiling). The final production build is 238.6 KB initial JavaScript gzip against the 250 KB budget. Fake-signer exclusion, lazy transport/export/restore/re-key, unchanged document CSP and the emitted worker's hosting/offline-precache checks passed. The workspace was restored to this production build before continuing.
