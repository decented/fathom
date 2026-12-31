# Public-relays run (opt-in)

M4 task 12b. `test/manual/public-relays.spec.ts` runs the two-device flow of `test/e2e/two-device.spec.ts` against real public relays and Blossom servers plus one relay of our own in Docker. It publishes throwaway test data (the test signer's fixed person, fresh device keys, encrypted facts and an encrypted photo) to public servers, so it is never part of `npm run e2e`: it lives in `test/manual/`, has its own config (`playwright.public.config.ts`) and skips itself unless `FATHOM_PUBLIC_RELAYS=1`.

## Run it

```
test/manual/own-relay/up.sh          # strfry (NIP-01/09/42/77, no write policy, 1 MiB events) behind Caddy's internal CA on wss://localhost:47443
npm run e2e:public-relays            # builds with the test signer, then runs the spec (about 6 minutes)
test/manual/own-relay/down.sh        # removes fathom-12b-strfry, fathom-12b-caddy, their network and volume
```

The browser trusts the relay's certificate through the same `--ignore-certificate-errors` launch argument the other two-browser specs use (`appOriginUse`). Environment: `FATHOM_OWN_RELAY` (default `wss://localhost:47443`), `FATHOM_OWN_RELAY_CONTAINER` (the container scenario 4c stops, default `fathom-12b-caddy`), `FATHOM_PUBLIC_RELAY_LIST` and `FATHOM_PUBLIC_MEDIA_LIST` (comma separated; replace the default public relays `relay.primal.net`, `relay.ditto.pub` and media servers `blossom.ditto.pub`, `nostr.download`; blossom.yakihonne.com replaced by nostr.download 31 December 2026: it now refuses encrypted uploads (415, "Only image, audio and video files are accepted"); cdn.hzrd149.com removed 9 December 2026: uploads refused (401) on two probes, 8 and 9 December 2026; the probe output is not kept in this repository), `FATHOM_PUBLIC_LOG` (default `test-results/public-relays`).

## What it does

Scenarios, in order: 1 switch device A to mode 2 naming the three relays and two media servers; 2 add B by camera and see the entry written before B; 3 an entry A to B and one B to A, live; 4 B offline while A writes, back online; A offline while B writes, back online; 4c the own relay stopped while B is away (B catches up from the public relays alone), then started again; 5 a record change (a member renamed); 6 a photo A to B; 7 remove B; 8 A deletes this run's entries (NIP-09 deletions and Blossom DELETE go out only after settling, so they are not observed in the run).

Every WebSocket frame of both devices (the page and the sync Worker) and every request to a media server is recorded with a timestamp (`test/manual/observer.ts`, Playwright's own frame events). Each step prints its time; at the end the run prints, per relay, the connections, OK latencies and refusals, CLOSED/NOTICE/AUTH/NEG-ERR frames, and writes `report-<run>.json` and `wire-<run>.json` to the log directory. The report lists the ids of every event published, so the leftovers on the public relays can be traced.

## Leftovers

Device keys live only in the browser profile of the run, so the encrypted facts, gift wraps and photo blobs the run published stay on the public servers (nothing is readable without the family's keys). The deletion requests of scenario 8 are held for 7 days by design.

## What the first runs showed (31 Oct 2026)

All scenarios pass; with relay.primal.net in the list a device that has not yet compared its facts with it waits 90 s for a NEG-MSG that never comes (primal answers NEG-OPEN with `NOTICE ["ERROR: bad msg: negentropy disabled"]`, not `NEG-ERR`), and a fact that arrives live meanwhile is not shown until that wait ends. The runs print this as `late arrival of ...`. Fixed in task 12c: such a NOTICE now refuses the comparison at once (the relay is paged), and a NEG-OPEN with no reply at all ends after 15 s; a comparison or page read waiting on any relay no longer holds back live facts (`m4-relay-limits.md`). With the own relay and relay.ditto.pub alone every step took under 3 seconds. Both Blossom servers took the upload (about 1 s) and the other device fetched from the first one listed.
