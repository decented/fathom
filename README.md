# Fathom

Fathom is a place to plan and document your projects, and to build proof of the work you did. Keep each project's to-dos and deadlines together and log the work as it happens, with notes, photos and voice. The log becomes a timeline that is signed, can be timestamped, and can be shown to someone else and checked. As convincing fakes get easier to make, a record kept while the work was done is evidence that a finished piece alone can't give.

It is for home-educating families, people teaching themselves and professionals keeping a record of their work. Adults and children each have a space of their own, and a family calendar keeps time for the work. Everyone signs in with a Signet identity; data lives on the family's devices, encrypted, and syncs through relays and media servers the family chooses.

## State of the project

Early development. The Android app is published on Zapstore as an early version. There is no hosted copy, and the features change from one commit to the next. Families run Fathom themselves; the publisher runs no service.

## What it is built on

Fathom is a decented project under the MIT licence, built on ForgeSworn technology. The sign-in library `signet-login`, the key-handling library `keystore-kit`, the `dominion-protocol` encryption and the `@forgesworn/qr` library are ForgeSworn packages (see `package.json`). Sign-in goes through a signer app that holds the person's keys; the one the app is built for is My Signet. Data moves over Nostr relays (`nostr-tools`) and media servers. The app is a SvelteKit web app, packaged for Android with Capacitor and for the desktop with Tauri.

## Build from source

You need Node 22.13 or later (`engines` in `package.json`).

    npm ci
    npm run check    # sync, scrub, globals, purity, literals, type check, svelte-check, unit tests
    npm run e2e:flows  # browser flows, see Development below

`npm test` runs the unit tests alone. The Android app and the Linux desktop package have their own build steps and prerequisites: see [docs/m5-release.md](docs/m5-release.md). To make the static web bundle for a host of your own, see Hosting below.

## Documentation

- The `docs/` folder holds a note for each part of the app. [docs/engineering-notes.md](docs/engineering-notes.md) holds the engineering notes that used to open this file.
- The code cites a specification by chapter and section ("spec 09 §4"). The specification is in [`spec/`](spec/README.md).
- [docs/what-the-app-contacts.md](docs/what-the-app-contacts.md) says what a build connects to, when, and what it sends.
- [SECURITY.md](SECURITY.md) says how to report a vulnerability, and [CONTRIBUTING.md](CONTRIBUTING.md) how to contribute.

## Development

    npm install
    npm run check    # scrub gate, core-globals gate, type check, tests

For browser flows, install both Chromium and its headless shell with `npx playwright install --with-deps chromium`, then run `npm run e2e:flows`. Most flows use the shell; native notification-consent tests use full Chromium's new headless mode because the shell reports notification permission as denied even after a browser permission grant. The performance project uses only the shell. Browser runs make a test-signer build; restore a production build with `npm run check:build` afterward and avoid concurrent builds in the same checkout.

## Hosting

`VITE_FATHOM_TARGET` (`web` by default, `android` or `desktop`) picks the build target; `npm run check:build` builds and checks each target in turn and leaves the web build in `build/`, and `npm run build:android` builds the Android one. The build in `build/` is a static single-page app. It must be built without `VITE_FATHOM_TEST_SIGNER` (`npm run check:build` proves it) and served from a domain root (not a sub-path), with:

- `/` answering with a plain 200 (not a redirect), and every other route falling back to `200.html` (for example `try_files {path} /200.html`).
- `Cache-Control: no-cache` on `/`, `/index.html`, `/200.html`, `/service-worker.js`, `/sw.js`, `/manifest.webmanifest` and `/_app/version.json`; `immutable` on `/_app/immutable/*`.
- The host must send `Content-Security-Policy: frame-ancestors 'none'` (or `X-Frame-Options: DENY`): a meta policy cannot, and the in-app confirmations are the only gate on identity signatures, so the app must not be framed.
- The host must not rewrite the HTML (minifiers, Rocket Loader and the like): the page's one inline script is allowed by a hash, and a rewrite breaks it and leaves a blank page.
- The content security policy is in the page itself (a meta tag, written by the build). `Permissions-Policy: camera=(self), microphone=(self)` lets the entry editor capture photos and recordings.
- `/sw.js` is a small worker that removes the previous Fathom app's worker on an origin that once served it. Keep it for a few releases.
- Keep the previous release's `/_app/immutable/*` files for a while if the host allows it: a tab opened before a deploy can still ask for a chunk of the old build.
- Never deploy a local `build/` made after `npm run e2e`: that is the test-signer build.

### Making the bundle

Self-hosting needs the static build, not the apps. From a clean checkout: `npm ci`, then `npm run check:build` (it builds each target in turn and checks it; the web build is the last and stays in `build/`), then copy the contents of `build/` to the host's document root. Make it from a checkout that has not run `npm run e2e` since its last `check:build` (that leaves the test-signer build in `build/`), and never serve a build made with `VITE_FATHOM_TEST_SIGNER`. The only setting a host may want to change at build time is the signer relay list (below); the domain, HTTPS and the headers are the host's. Nothing is published for you: there is no hosted copy and no download address. The Android and desktop installers are a different route (`docs/m5-release.md`). The Linux `.deb` installs the MIT licence and the third-party notices as `/usr/share/doc/fathom/copyright`, made at build time from the notices the app embeds, and its version is the app's (`package.json`); the Android package leaves out the Cordova framework's allowlist test pages.

### What a self-hosted copy needs, in one place

- **HTTPS.** Serve the app over `https://`. The family's relays are `wss://` addresses and its media servers `https://` addresses (Settings, Storage accepts no others), and browsers give a service worker and the camera and microphone only to a secure page. The page is a static file, so any static host that can send the headers below will do.
- **The sync worker's response headers.** Mode 2 (syncing through relays) runs in one worker file, `sync-worker-entry-<hash>.js`. Before it starts, the app fetches that file and refuses to start it unless the answer is a plain `200` (no redirect, same address), a JavaScript content type, and a `Content-Security-Policy` header exactly equal to the one below. There is no fallback: without that header, syncing through relays (mode 2) does not start, setting up another device from a code does not work, and the farewell to the relays a family left (which a switch from mode 2 to mode 1 sends) does not go out, because all three use that worker; the rest of mode 1 (this device only) still works. Send, for that one file:

        Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src https: wss:; worker-src 'none'; object-src 'none'; base-uri 'none'
        Cross-Origin-Resource-Policy: same-origin
        X-Content-Type-Options: nosniff

  `npm run build` writes these for you: `build/_headers` (the syntax Netlify and Cloudflare Pages read) and `build/sync-worker-hosting.json` (the worker's path and the policy, for any other host). The file name changes with each build, so apply the rule from the generated files, not from a copy. `npm run check:sync-worker` checks that the generated rules cover the emitted worker; it does not check what your host actually sends, so look at the real response (for example with `curl -I`). If you change the headers after a visitor has cached the old worker, publish a new build so their cached copy carries the new policy.
- **Media servers that accept your origin.** Photos, recordings and videos are sent to and fetched from the family's media servers by the page's own worker, so each server must answer the browser's cross-origin check for your site's address (`https://` and your domain). Uploads (`PUT /upload`) send `Content-Type`, `X-SHA-256` and `Authorization`, and deletes (`DELETE`) send `Authorization`, so the server must allow those methods and headers in its answer to the browser's preflight request, and must send `Access-Control-Allow-Origin` for your origin (or `*`). The two servers Fathom suggests (`https://blossom.ditto.pub` and `https://blossom.yakihonne.com`) answered a plain request with `*` for the four app origins on 2 November 2026 (`docs/m5-media-cors.md`); that run did not repeat the preflight for those origins, and no preflight check on record included `X-SHA-256`. A server can change too. Test a server you add with a real upload before the family relies on it. A relay sees your domain as the `Origin` header; if a relay admits only listed origins, it must list yours.
- **The signer relays.** See "Signer relays" below. They are chosen when you build, and the app names them on About, Settings, Storage and the Sync panel (they come from the build's own list, not from the wording).
- **Timestamp calendars and block explorers.** `src/lib/app/proof-endpoints.json` names, in one file, the OpenTimestamps calendars and the block explorers (Esplora API) the app may contact for evidence timestamps, run by other people. The page's policy (`connect-src`) names exactly these origins besides the signer relays, and no code or message holds a host of its own. Neither is contacted unless a person chooses: a calendar only if an adult turns on "timestamp my confirmed work" in Settings (off by default; what it sends is a random-looking number made from each batch, never what was written), an explorer only when someone presses "Check online" on the Check evidence page, and only the one they choose. Each must answer the browser's cross-origin check for your site's address; the explorers send `Access-Control-Allow-Origin: *`. `docs/m7-timestamps.md` has the details.
- **What the app says about where data goes.** About, Settings, Storage and the Sync panel say, per storage mode, what leaves the device. In mode 1: only encrypted signing messages, through the signer relays the build names, and, for up to 30 days after leaving mode 2, the device that made the change may contact the relays that were left, to tell them about it. In mode 2: encrypted copies also go to the family's relays and media servers, which the screens name from the signed family record. Both modes: the timestamp calendars (only if turned on) and the block explorers (only when "Check online" is pressed), which the screens name from the shipped file. This describes what Fathom itself contacts. It cannot describe what your web host logs about visitors, or what a browser or system webview contacts on its own.

### Signer relays

Signing in works through a Nostr relay that both Fathom and the person's signer (My Signet) use. A build ships two, `wss://relay.primal.net` and `wss://relay.damus.io` (`src/lib/app/signer-relays.json`), run by other people. Every adult's or guardian's open, in every storage mode, connects to them, and sign-in cannot work if none is reachable, so a self-hosted copy depends on them unless you build with your own list. The page's content security policy allows connections to this origin, these relays and the timestamp calendars and block explorers named in `src/lib/app/proof-endpoints.json` (below), and a pasted bunker link naming none of the relays is refused.

To use other relays, set `VITE_FATHOM_SIGNER_RELAYS` in the environment of the build (not in a `.env` file) to a comma- or space-separated list of `wss://host[:port]` addresses:

    VITE_FATHOM_SIGNER_RELAYS="wss://relay.example, wss://relay.example.org:8443" npm run check:build

- Unset or empty is the shipped list. A value that is set but is not such a list (another scheme, a path, a query, or only separators such as a lone comma) fails the build.
- The list is fixed in the build: the same resolver (`scripts/signer-relays.mjs`) writes the page's policy and pins the list in the code, so there is no setting at run time and the two cannot differ. A build holds only its own list in its policy. In its code it holds none of the shipped signer relays unless you name them, with one exception: `relay.primal.net` is also one of the relays the app suggests to a family (`src/lib/app/suggested-endpoints.json`), so a private build still names it, as that suggestion, and its policy does not allow it.
- Changing the list makes devices already signed in pair again. A device keeps the signer link it paired with, and that link names the signer relays it was made on. The page's policy refuses any relay outside this build's list, so a stored link whose relays are all outside the list can never connect. When the app opens a profile with such a link, it clears the link and asks the person to pair with Signet again, once, on the new list (`src/lib/app/key-names.ts`, `relay-not-allowed`; `src/lib/app/runtime.ts`). To spare everyone that step, keep at least one of the old relays in the new list.
- Name at least two, so that one failure does not stop sign-in, and name relays your signers actually listen on. My Signet chooses its own relays and has moved them before, so check them against each My Signet release.
- Each relay must accept the app's origin: the `https://` address you serve it from, `https://localhost` in the Android app and `fathom://localhost` in the desktop app on Linux and macOS (`https://fathom.localhost` on Windows).
- `npm run check:build` checks each build's output: the policy and the code name exactly the build's signer relays (the build records its list in `.fathom-build.json`, which the check reads), and no other `wss://`, `ws://`, `https://` or `http://` address appears beyond the suggested family relays and media servers, the timestamp calendars and block explorers of `proof-endpoints.json`, five inert references (documentation links and namespace or base strings that nothing fetches), the link to Fathom's source in About (the check allows that one address, written as a whole quoted string and nothing longer, and refuses any other address on its host that is written out in the built files; the licence and notice texts that come with a build, which are the third-party notices, Fathom's licence and the original font licences, are exempt) and, in the Android build only, the link to My Signet (`scripts/signer-relays-check.mjs`). `npm run apk:trial` runs the same check. The `signet-login` import is pointed at its signers module (`vite.config.ts`), so no build holds that library's own default relay, server or My Signet address. `npm run test:signer-relays-build` makes a shipped and a private-list build and checks both.

## Licence

MIT
