# What a Fathom build contacts

This page says what a Fathom build can connect to, when, and what it sends. Every statement can be checked in the code or in the wording the app shows (the source is named beside it). The specification's table of the same facts is spec 14 §10. The hosts named here are tied to the code by a test (`test/what-the-app-contacts.test.ts`): it fails if a host is added to one of the three endpoint files below without this page naming it, or if this page names a host that is in none of them and not on the test's short allow-list.

This page covers what Fathom itself contacts. It cannot cover what your web host logs about visitors, or what a browser or the system webview of the Android and desktop apps contacts on its own ([README, Hosting](../README.md#hosting)).

## Before anything is chosen

- A web build is fetched from the host that serves it. The Android and desktop apps serve the page from the device.
- Signer relays are contacted when an adult or guardian signs in and at each open, in every storage mode (below), except on an Android phone that signs through My Signet on the same phone, which uses no relay. A child's profile opens no signer connection (spec 14 §10).
- The suggested family relays and media servers pre-fill a form. Nothing is sent to them until a managing guardian confirms them (spec 14 §10).

## Signer relays

Sign-in goes through a Nostr relay that both Fathom and the person's signer (My Signet) use. A build ships two, run by other people (`src/lib/app/signer-relays.json`):

- `wss://relay.primal.net`
- `wss://relay.damus.io`

Fathom sends encrypted messages to them. A relay cannot read them; it can see the device's internet address, when each message is sent, and the public keys at each end (`where.signers` in `messages/en-GB.json`). The list is fixed when the build is made; a deployment can build with its own (README, [Signer relays](../README.md#signer-relays)). In the Android app, "Use My Signet on this phone" connects the two apps directly instead of through signer relays (`where.signers`; spec 01 §2), so that sign-in contacts no relay. The same-phone code in `src/lib/platform/android/nip55.ts` names none. The page's content security policy allows connections to the page's own origin, the build's signer relays, and the calendars and explorers below, and no others (`scripts/csp.mjs`).

## Family relays and media servers

A family chooses its own relays and media servers in Settings, Storage; they must be `wss://` and `https://` addresses. The app pre-fills an editable list of servers run by other people (`src/lib/app/suggested-endpoints.json`):

- relays: `wss://relay.primal.net`, `wss://relay.ditto.pub`, `wss://relay.illuminodes.com`
- media servers: `https://blossom.ditto.pub`, `https://blossom.yakihonne.com`

What is contacted depends on the storage mode (`where.mode1` and `where.mode2` in `messages/en-GB.json`):

- **Mode 1, this device only.** Apart from the signing messages, what a person writes and their photos stay on the device. For up to 30 days after a family leaves mode 2, the device that made the switch may contact the relays it left, to tell them about it.
- **Mode 2, syncing through relays.** Encrypted copies of what is written go to the family's relays, and encrypted copies of photos and recordings go to its media servers, if the family's record names any. A relay or media server cannot read them. It can see how much is stored and when, the keys of the devices that sent it, a code that groups the family's devices together, the key of each person a private message is addressed to, each device's internet address, the address of the app or website the request came from, and that the request came from Fathom (`where.mode2.see`). A media server also sees which device sent or asked for each photo or recording, and when (`where.mode2.seeMedia`).
- **A calendar the organiser shares by link (mode 2 only).** While a share is on, the organiser's device sends that calendar's events, encrypted, to at most three of the family's relays that the organiser ticks in Share, on a connection of its own, and once more when the share is stopped. Sharing is off in mode 1 (`where.shared`; `src/lib/ui/settings/share-screen.ts`, `src/lib/app/calendar-publisher.ts`). The people who read it contact the relays the calendar's code names, as described below.

These requests are made by the sync worker, not by the page, and the worker's own response policy allows `connect-src https: wss:` (README, [Hosting](../README.md#hosting); the build writes that policy and `npm run check:sync-worker` checks it covers the emitted worker). Relays named in a community-calendar link or a shared calendar's code are contacted only while that calendar is shown, or shared with children; a child's profile makes no such contact (spec 14 §10). A guardian who taps "Read this page" in calendar capture makes one fetch of that page (spec 14 §10; `src/lib/ui/calendar/capture/read-page.ts`).

## Relays named in an invite or a set-up code

When a person joins a family from a guardian's invite, or adds a device from a set-up code over relays, the code itself names the relays to use. Whoever made the code chose them, so they are not from the build's lists and nothing on this page can name them in advance. The new device sends its encrypted first message to every relay the code names and reads from them what comes back (`src/lib/app/guardian-join.ts`, which uses `invite.relays` to read and to send; `src/lib/app/device-setup-target-hello.ts`, whose relays are the ones the scanned code names, and `src/lib/platform/browser/device-setup-relays.ts`, which sends to each). As with any relay, each can see the device's internet address and when a message is sent; what the messages say is encrypted. Only wss:// addresses are accepted in a set-up code (`src/lib/core/sync/device-setup-qr.ts`).

## Timestamp calendars and block explorers

Both are listed in one file, `src/lib/app/proof-endpoints.json`, run by other people, and named nowhere else in what ships (one explorer's host also appears in a comment in `src/lib/app/stamp.ts`, which is not shipped). Neither is contacted unless a person chooses.

- **Timestamp calendars**, only if an adult turns on timestamping in Settings (off by default). Each is a pool the app submits to and a host that answers later checks:
  - `https://a.pool.opentimestamps.org`, upgraded at `https://alice.btc.calendar.opentimestamps.org`
  - `https://a.pool.eternitywall.com`, upgraded at `https://finney.calendar.eternitywall.com`
  - `https://b.pool.opentimestamps.org`, upgraded at `https://bob.btc.calendar.opentimestamps.org`

  What is sent is a random-looking number made from each batch of signed work, never what was written. A calendar sees the device's internet address, the address of the app and the time (`where.proof.stamp`). When timestamping is turned on, the app also sends the same kind of number for up to the 500 most recent batches this device has already confirmed, including batches an adult signs as a child's named guardian (`BACKFILL_LIMIT` in `src/lib/app/stamp.ts`). A child's own device sends nothing.
- **Block explorers**, only when someone presses "Check online" on the Check evidence page, and only the one they choose: `https://mempool.space/api` and `https://blockstream.info/api`. The explorer is asked for the Bitcoin blocks the file's timestamps name, and sees the device's internet address, the address of the app and those block numbers, nothing else from the file (`where.proof.check`).

## My Signet on Android

Only the Android build holds the address `https://mysignet.app`, for the "Open with Signet" link. The link carries a one-time pairing request: the public key this device uses for the session, the signer relays, a one-time code, the permissions asked for, and the app's name and address. If Android hands the link to the My Signet app, nothing goes to the website. If it does not, the link opens in a browser, and the website receives the request and the phone's internet address (`where.signetLink` in `messages/android/en-GB.json`). `scripts/signer-relays-check.mjs` fails a web or desktop build that holds this address.

## The link to the source

About shows a link to `https://github.com/decented/fathom` (`SOURCE_REPO`, `src/lib/ui/settings/about.ts`). It is a link a person may follow in their own browser (it opens in a new window, and the desktop app hands it to the system browser); no build contacts it, and the page's policy does not allow a connection to it. `npm run check:signer-relays` allows that one address, written as a whole quoted string and nothing longer, and refuses any other address on its host that is written out in the built files; the licence and notice texts that come with a build (third-party notices, Fathom's licence, the original font licences) are exempt.

## AI providers

Fathom contacts an AI service only if a guardian has set one up, and then only when someone uses a feature that needs it (guided questions, a summary, transcription of a recording, reading a post, page or poster photo for the calendar), plus a request for the service's list of models before each use and a short test request when a connection is tested or a model is checked (`where.ai` in `messages/en-GB.json`). The guardian picks a provider from a list (`src/lib/ai/presets.json`) or enters an address; nothing in that list is contacted by choosing it alone. A guardian can assign a connection to a child, whose device then uses it the same way (`docs/m6-ai.md`).

The service receives what Fathom shows the person before it is sent (a recording, for transcription), and the guardian's key for that service in a request header. It can see the device's internet address and the address of the app. A request to read a calendar item also carries the device's time zone and the fixed language tag `en-GB` (`src/lib/ui/calendar/capture/PosterReader.svelte`, `src/lib/ai/poster.ts`). The request is made by the sync worker, with no cookies, no referrer and no redirects followed (`src/lib/platform/browser/model-worker.ts`). A model that runs on the device stays on it.

## What is not contacted

- **No service run by the publisher.** The shipped lists above name only hosts run by other people. `npm run check:signer-relays` fails a build that names a relay the project runs which its list did not ask for (`scripts/signer-relays-check.mjs`).
- **No analytics, crash reporting, remote logging, advertising, update checks or discovery service** (spec 14 §10). These checks enforce it from the outside:
  - `npm run check:csp` fails a built page whose policy allows any origin beyond its own, the signer relays, the calendars and the explorers (`scripts/csp.mjs`).
  - `npm run check:signer-relays` fails a built output that names any `wss://`, `ws://`, `https://` or `http://` address beyond the signer relays, the suggested servers, the calendars and explorers, the address of My Signet (Android build only), the link to the source in About (allowed only as a whole quoted string and nothing longer; any other address on its host that is written out in a build is refused) and five inert references that nothing fetches (README, [Signer relays](../README.md#signer-relays)). It checks the code a build ships. The licence and notice texts that come with the build (the third-party notices, Fathom's own licence and the original font licences) are exempt, because the web addresses in them are not something the app contacts (`scripts/signer-relays-check.mjs`).
  - `test/e2e/contacts.spec.ts` runs the web build with its network recorded at the browser boundary and compares what it asked for with the list in spec 14 §10.
  - `test/contacts-static.test.ts` reads the Android and desktop packages for a network client or an analytics, crash-reporting or advertising component. The comment at the top of `scripts/contacts-static.mjs` says a deny-list is not proof that nothing connects.
- Hosts a family or guardian chooses (relays, media servers, an AI service) are theirs; none of these checks can name them in advance.
