# M4 task 8: media consent from the family record, and Blossom fetch

## Consent follows the family record

The media warning (spec 05 §1) is confirmed in the dialog that signs the record version naming the media servers (`storage-mode.ts`, for a 1 to 2 switch and a 2 to 2 change). So an accepted mode-2 record with at least one media server is that confirmation, on every device of the family, and uploads need no per-session review. `app/media-consent-record.ts` finds the **version that set the media list**: the first record of the run of consecutive versions that are mode 2 with the same set of servers (order ignored). A later version that leaves the list alone (a new member, a relay change) keeps the consent; a changed list, or a pass through mode 1, is a new confirmation in a new version.

`runtime.ts` makes the Core's media policy `upload` when the newest accepted record is such a version. The Core still proves references, held bytes, erasure barriers, the live device binding and the signed device credential on its own; only the policy answer changed. Per-file repair is unchanged.

**A profile cannot stop it.** There is no per-profile stop: the family declines by naming no media servers. With none, an entry still syncs and its media is marked "on this device only" (spec 05 §5; `outbox-session.ts` answers `device-only: no-media-servers`, and `runtime-record-consent.test.ts` checks it through the Runtime), so other devices show the placeholder and no entry is held for want of a media server. `ProfileSession.mediaConsentState()` answers `'record'` when the record's consent is what allows uploads; Settings then says so ("Media uploads are allowed by the family's media servers") and offers neither Stop nor Review. The per-session review (`media-consent.ts`, "Review media uploads", with its one-use token, local lane, Settings dialog and Stop) was removed: it could not be reached in a real app. With no media servers named, Settings says the media stays on the device. Tests that need an unknown consent pass `recordMediaConsent: false` (`RuntimePorts`; `AppOptions` for the end-to-end fixtures).

## Fetch

A received entry that names a blob this device lacks has it read from the family's media servers:

- **Which blobs**: `media-fetch-missing.ts` lists the blobs named by accepted `entry` facts (`mediaRefSizes`: hash and the declared ciphertext length), newest fact first, minus blobs held (`blobsHeld`, key only) and blobs in the erasure barrier. It reads in chunks of 256 and stops once it has a pass (32).
- **When**: after every snapshot change, once a session's lease is selected, on each scheduler round (30 s while visible), and on "Sync now". Only foreground (`visible`), reconnect (`online`) and Sync now clear the retry wait, not focus or a save. Only the writer tab, mode 2, at least one media server, visible and online. A blob no server had, or that could not be stored (a full disk: the pass ends there), waits 60 s, then doubles to an hour (in memory); a pass that could not store anything or load its transport backs the whole lane off the same way; a pass that stored something and still has blobs missing queues the next at once.
- **How**: a `media-fetch` operation on the **media lane** (`runtime-media-fetch.ts`, loaded lazily with the same `createLazyRuntimeAction` the media repair uses), under the one origin network lock. It tries the servers in the order the family record lists them, one blob at a time (a server that times out or cannot be reached is skipped for the rest of the pass), through a view on the shared sync Worker (`fetchBlob`). Retrieval needs no credential and no upload consent.
- **Worker**: `download` (host to Worker) and `download-result` / `download-settled` (Worker to host) mirror the upload messages. The Worker's `startBlossomFetch` (`platform/browser/blossom-fetch.ts`) does `GET <origin>/<sha256>` (CORS, no credentials, no redirects, no cache), reads a bounded stream into a buffer of the declared size and hashes it as it arrives; a longer or shorter body, a wrong hash or a non-200 answer is a refusal (404 and other 4xx), a connection error (408, 429, 5xx) or a protocol error. The checked bytes come back in the result message by transfer. On the host a retrieval is a blob job with its own slot: one retrieval at a time pool-wide, apart from the one upload. Size bounds are the upload side's (1 byte to 200 MiB plus 28), the overall ceiling the upload's network deadline (840 s) and the host cap its 1000 s.
- **Hand-over**: `Fathom.receiveBlobs`, which refuses a hash in the erasure barrier and checks the SHA-256 again. A refusal for the barrier ends that blob without a retry; any other drop tries the next server.

## Placeholder

`MediaImage` and `MediaPlayer` show the style-bearing `entry.mediaElsewhere` ("on another device") while a blob is missing. `ProfileSession.subscribeBlobs` reports stored hashes; `ui/log/blob-arrivals.ts` turns them into a per-hash version that the views read, so a placeholder opens the file when it arrives. Only an image that is showing the note follows arrivals; the others are not touched.

## Not here

The weekly repair pass and "repair now" do not queue a fetch by themselves; the 30 s scheduler round, a snapshot change and Sync now do. The re-upload sweep (a blob a server lacks, re-sent from a device that holds it) is not built: media repair stays per blob.

Blossom DELETE and everything in deletion, tombstones and NIP-09 (task 11a). Uploads of a second guardian's or a child's blobs: the policy answers `upload` on any device of the family, but the Core's own checks decide.
