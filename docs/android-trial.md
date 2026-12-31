# Android single-device trial

This page records how the Android app is built, what it does on a phone and how it is tried. The record of individual phone runs is not published.

This trial brings the current organiser and journal to Android. It uses the same
app as the browser trial, bundled inside the APK. It stores wrapping state under
a non-exportable Android Keystore key and uses Android's document picker to save
encrypted backups and calendar files and to choose a backup for restoration.

Family sync (mode 2) works in the app: the sync Worker runs under its exact
policy as on the web (see "Mode 2 in the app" below). Adding a device by camera
works with the app as the new device or as the existing one (see "Device set-up
in the app"). Unlocking with biometrics is built for Android 9 and later (see
`docs/m5-android-biometrics.md`; not yet shown to work on a device), and the PIN
always stays.
The app tries to remind you while it is closed (see `docs/m5-android-reminders.md`;
not yet shown to work on a device), showing only fixed words (open Fathom and unlock it to find the item in your calendar). Keep regular encrypted `.fathom` backups.
Android's automatic backup and device transfer exclude the app's private data;
use Fathom's encrypted export to move or recover a family.

## Try it

Install the signed Fathom APK on Android 8 or later, with an up-to-date
Android System WebView. Initial emulator verification uses Android 16 and WebView
133. Physical checks also pass on a Pixel 8 with Android 17/Vanadium 156
and a OnePlus 8T with Android 14/WebView 155. These cover launch and layout,
real Keystore/PIN protection, in-place signed updates, and native document
save/cancel with exact readback. Real Signet pairing still needs a manual
trial. Mode 2 between the app and a browser device was trialled on the Pixel 8
(see "Mode 2 trial on a phone").

Open Fathom and choose **Set up Fathom**. Connect your real My Signet using
the existing NIP-46 pairing flow; after approving in My Signet, return to Fathom.
If you have already started your family in the browser, export an encrypted
backup there and choose **Restore from file** on Android instead of creating a
second family; a family that syncs through its servers keeps syncing on the
phone.

Try entries, photos or file attachments, projects, to-dos, calendar and guided
writing. A separate [existing-photo picker mitigation](m5-android-photo-import.md)
is being checked on the host after a Photo Picker import failure in normal v9;
it has not been installed or verified on the phones. The same local candidate
also [migrates QR generation and scanning](qr-library.md) to `@forgesworn/qr`
0.3.14; physical scanning acceptance remains pending. Save an encrypted backup through **Settings → Backup**. Wait for the
saved message after Android's picker has closed. Cancelling the picker leaves
the last-backup date unchanged. Calendar export saves a plaintext `.ics` file
only when you choose it.

The APK bundles its assets and opens offline. Connecting to My Signet still
requires a network connection. Automated checks use fixtures or an isolated
offline emulator; they do not approve requests with anyone's real Signet.

## Saving a file

The suggested export name is not necessarily the saved name: Android lets the
person rename it in the picker. The native callback queries the selected URI's
`OpenableColumns.DISPLAY_NAME` and returns that optional label with its opaque
write ticket. The URI and write authority stay native. Missing, refused, blank,
control-containing or over-512-character metadata leaves the label unknown;
metadata failure does not abort a valid save. The page waits for native close
before returning a `SavedFile` result, `{ name: string | null }`. A null result
means cancellation; `{ name: null }` is a completed save. The backup screen then
says the file was saved without inventing a filename and updates its last-export
date normally. A known provider name is shown as text, never used as a path.

**Nothing half-written is left behind** (R7-04; the same intent as the desktop
temporary file and rename, spec 05 §9, 14 §3). `FathomFilesPlugin.kt` writes
straight into the document the person chose, so on an abort, a failed or
incomplete write, or a page start (a reload or renderer recovery, told to it by
`FathomWebViewClient.onPageStarted`, because Capacitor drops a page listener that
a plugin registers in `load()`) it closes the stream and
asks the provider to delete that document (`DocumentsContract.deleteDocument`,
best effort: a failed delete is logged without the name, not thrown). The same
page start frees the single save slot, so a reload mid-save no longer leaves
every later save `Busy`. A completed save is never deleted. The state lives in
`DocumentWrite` and `SaveSlot`: `DocumentWriteStateTest` (JVM) covers abort,
failure, reset and completion; `DocumentSaveCleanupTest` (connected) runs the
same against a real documents provider (`TestDocumentsProvider`, test APK only).
Not covered: the real picker's provider, which a phone pass must check.

**A file that was there before is never written over.** Android's picker lets the
person choose an existing file and asks whether to replace it, but offers no
temporary name to write under: opening the file for writing empties it at once,
and a save that then fails would delete it, perhaps the family's only backup. So
the plugin first finds whether the chosen document holds anything (`documentHolds`).
It believes the provider's `OpenableColumns.SIZE` only when that is above 0;
otherwise it opens the file read only and asks for its first byte, for up to 20
seconds:

- it holds something: the save is refused with the code `NameTaken`, the document
  is not opened or deleted, and the page asks for a new name (`files.nameTaken`);
- it was seen to be empty, as one the picker has just made is: it is opened, and
  deleted if the save fails;
- it cannot be read but the provider says 0: it is opened, and not deleted if the
  save fails;
- nobody can say: the save is refused with the code `PlaceUnknown`, and the page asks
  for another folder (`files.placeUnknown`).

If Android stops the app, or the page reloads, while the picker is open, no page
is left to write: the document is not opened, and is deleted only if it was seen
to be empty. A document still in the save slot when another opens is abandoned.
`ChosenDocumentTest` (JVM) covers these rules; the same against a real provider is
in `DocumentSaveCleanupTest`.

## Build a signed trial

Install Node 22.13+, Java 21 and the Android SDK platform/build tools 36, then:

```sh
npm ci
export ANDROID_HOME=/path/to/android-sdk
export FATHOM_TRIAL_SIGNING_DIR=/path/to/private-persistent-signing-folder
npm run apk:trial
```

The first invocation creates the trial signing identity in that private folder.
The builder resolves directory symlinks and requires the destination to be outside this
repository, its Git metadata and its attached worktrees. Keep the folder safe. Later APKs
need the same identity to update the installed app while preserving its data.

Only one trial build can use a checkout or a signing folder at a time. If a build was
interrupted, check that it and its build tools have exited before removing either empty
lock directory named by the next invocation. Gradle produces an unsigned release and
signing happens outside Gradle. The builder reserves the next version code before signing
and places the APK at its final path after signature verification. A failed signing or
verification attempt can leave a gap in the version sequence. Keep the version counter
alongside the key and password. The builder refuses test-signer builds and has no install
or publish step.

A release with a signing identity of its own, kept outside the repository and read by
Gradle itself, is described in `docs/m5-release.md`; the trial builder does not use it (it removes the earlier unsigned APK and runs Gradle with that signing switched off).

The package ID is `org.decented.fathom`, for a trial and a release alike. They are signed
with different identities, so neither can update the other. Trials 1 to 39 were a separate
app, `org.fathom.trial`. Kotlin and Java classes keep the `org.fathom.trial` namespace. Release APKs disable WebView debugging and bridge logging.
Native HTTP interception stays disabled; network calls keep using `fetch`.

## Mode 2 in the app

Spec 14 §2 lets the sync Worker start only when its entry answers from the same
URL, with no redirect, status 200, a JavaScript type and exactly the Worker
policy in a `Content-Security-Policy` response header. Capacitor's local server
(`https://localhost`, from the bundled assets) sends no such header, so the
shell adds it: `FathomWebViewClient` (in `android/app/src/main/java/org/fathom/trial/`)
extends Capacitor's `BridgeWebViewClient`, lets it answer every request as
before, and for the Worker entry path alone adds the headers that the web build's
own `_headers` file names for that path (`SyncWorkerHeaders` parses it: the exact
policy, `Cross-Origin-Resource-Policy: same-origin`, `X-Content-Type-Options:
nosniff`). The shell holds no copy of the policy. A missing `_headers`, no entry
rule, two rules (a broken one counts), a malformed header (a bad name, or a value with a line break or NUL), a duplicated or removed policy all add nothing, so the page's
check refuses and mode 2 stays unavailable: there is no fallback.

The Worker's relay sockets (`wss:` only) and media requests (`https:` only) go
out from `https://localhost`; servers see `Origin: https://localhost`, so a media
server must answer CORS for that origin (or `*`). `CapacitorHttp` stays off.
Cleartext stays off in every build.

Tests: `SyncWorkerHeadersTest` (JVM, the parser) and `SyncWorkerHeaderTest`
(instrumented: in the real WebView, the entry carries the exact headers, other
paths do not, and the module Worker starts), run with
`./gradlew -p android connectedDebugAndroidTest`. These tests prove that the
headers arrive and the Worker starts; they do not prove that the Worker enforces
the policy (enforcement is the WebView's).

## Wrapping vault

`NativeVault.kt` keeps one image per profile namespace in the private
SharedPreferences file `fathom-native-vault-v1`, sealed with AES-256-GCM under a
non-exportable Android Keystore key (alias `fathom-native-vault-v1:<namespace>`).
`load`, `commit` (compare-and-set on the revision, a new random 32-hex revision
each time) and `destroy` are the only verbs; `SharedPreferences.commit` is the
publication boundary, and a write it cannot confirm poisons the namespace for
the process (`StorageUncertain`).

- **Image format.** `v2.<revision>.<base64(nonce ‖ ciphertext ‖ tag)>`: the
  revision is in cleartext and bound by the AAD
  `fathom-native-vault-v2|<namespace>|<revision>`, and the plaintext
  `{revision, slots, grace}` repeats it. The 4a trial wrote `v1.<base64>` (AAD
  `fathom-native-vault-v1|<namespace>|snapshot`, the revision only inside); a v1
  image is still read, and the next commit writes it as v2. A load never writes.
- **A lock during a call.** A read or an unlock that a lock overtook ends `Locked`:
  no value and no "unlocked" leaves after a lock. A write (`put`, `delete`, `setPin`,
  `changePin`, `clearPin`) is told as it went: the checks that stop a write sit
  before its transaction, and one under way lands whatever a lock does. So a `put`
  or `delete` that settles has landed, and one refused `Locked` stored nothing, as in
  the browser store. A PIN call is checked at its start only: once under way it lands.
  `createWithKey` and a first unlock keep the check and can end `Locked` with the image
  stored. A read the lock overtook zeroes the value it had opened. A PIN call whose old
  grace handle could not be removed after the commit is told as done (that handle opens
  nothing). A native commit that fails stays that failure.
- **Destroy.** `destroy(namespace, revision)` compares `revision` with the v2
  header without the key (a v1 image is opened to compare; `"0"` means no image),
  so a profile whose Keystore key is lost can still be destroyed. `revision`
  null means the page found the image unopenable (`KeyLost` or `Corrupt`): it is
  destroyed only if it still will not open (an image that opens is `Busy`). Then
  the tombstone `destroyed:<namespace>` is committed with the image removed, and
  the Keystore alias is deleted if present. A tombstone consumes the namespace
  for good (`Destroyed`). A tombstone beside a remaining alias finishes the
  deletion on the next call, and says `Destroyed` only once the alias is gone; a
  tombstone beside a remaining image is `StorageUncertain`. Every caller that can
  repeat a KeyStore destroy treats `Destroyed` as done (a repeat after a crash);
  `first-run.ts`'s `dropKeys` uses a new id each run, so it has no repeat. Only bad
  bytes (`AEADBadTagException`, base64, JSON) are `Corrupt`. `KeyLost` is destroy
  authority, so only a missing key (`getKey` gives null) or an
  `UnrecoverableKeyException` with no cause says it. The Keystore provider wraps
  every keystore error in that exception with the error as its cause, and that is
  `NativeFailure`, as is any other Keystore failure: it destroys nothing.
  Follow-up, accepted for now: a key that is unusable for good but reported only
  through that generic path stays `NativeFailure`, so its re-key stops there, and a
  child profile's does too (`rekey.ts` `escrowChild` rethrows it, so the guardian's
  re-key waits). The way out needs a deliberate choice by the person, not a
  classification. The same goes for a permanently bad key blob at `cipher.init`.
- **Page side.** `platform/android/keystore.ts` mirrors the desktop keystore:
  `destroy` goes on past a load that fails with `KeyLost` or `Corrupt`, asks the
  shell first to destroy the image as unopenable, and only when it agrees (its
  tombstone is then durable) destroys the values over empty slots, committing
  nothing. A refusal changes nothing, and the next open reads the profile as it
  was. So the forgotten-lock re-key (spec 15 §4) and its cancel finish on a
  key-lost profile. A destroy repeated after a crash past the tombstone removes
  the values and handles left behind, then says `Destroyed`. All of the
  namespace's grace handles go with a destroy, including one an unopenable image
  named.
- **Biometric keys.** A destroy takes the namespace's biometric keys with the
  vault key (`docs/m5-android-biometrics.md`).
- **Tests.** `NativeVaultTest` (instrumented): the v2 header and its AAD binding,
  v1 images read and rewritten as v2 on commit, a key-lost profile destroyed by
  its header revision and as unopenable (v1, v2 and corrupt), only `"0"` for a
  never-written namespace. `platform/android/keystore.test.ts` and
  `app/rekey.test.ts` cover the page side.

## Device set-up in the app

Spec 02 §3's add-a-device ceremony runs in the app both ways: the app can be the
new device (target) and the existing one (source). The flows, screens and relay
traffic are the web's; only the key-scope proofs underneath change.

The browser's strict device set-up proofs read a profile's key wrapping from
localStorage (the `fathom-<id>.*` slots, enumerable and synchronous) and its
grace pair from the `fathom-keys` grace store under the namespace key. In the
app the slots are in the profile's vault image (above) and the grace pair is
split: the handle under `android-v1/<namespace>/<id>` with a marker, the
wrapped key in the image. Each proof keeps its guarantee over the image:

- **The key scope belongs to this profile.** The proofs read exactly the
  profile's image (`fathom-<id>` namespace, checked natively and in the page)
  and the grace handle its reference names (`DeviceSetupGrace` in
  `platform/browser/device-setup-wrapping.ts`: the key, the marker, the wrapped
  key from the image). The existing-scope reader gets the handle through the
  caller's own open `fathom-keys` connection (`getExisting` in
  `platform/android/keystore.ts`), never a new one.
- **No other writer.** Every Android KeyStore call and every proof takes the
  profile's vault lock (`fathom-android-vault-<id>`) first, before the keystore
  and key-I/O locks the browser proofs take. A proof's wrapping is held
  (`androidDeviceSetupStrings` in `platform/android/device-setup-wrapping.ts`):
  the image is loaded under that lock and served synchronously for the whole
  proof; slot writes are staged and committed with the native compare-and-set on
  the revision; at the end the image is loaded again, and a revision other than
  the one the hold read or wrote fails the proof (`Busy`). Ordinary I/O on the
  same KeyStore while a strict scope holds the vault is `Busy`, as in the
  browser, never a deadlock.
- **Durable before it is relied on.** A fresh key's image (stamp, `method`, grace
  reference) is committed before its work runs, so a kill after the registry
  reservation leaves an image every strict path opens. A slot write (the `removing-v1` stamp, the
  removal of `method`) is committed before the next step depends on it: the
  stamp before the removal receipt is written, the `method` removal before it is
  reported and before the registry row is retired. In the browser these hooks are
  no-ops and the proofs keep their exact timing.
- **A removal that stopped part-way finishes when asked again (spec 02 §3).** A kill
  after the keys were erased used to leave a row marked `rm1:` that no Remove could
  clear; the retry now finishes it, on the stamp, the row, the removal's Store shell
  and the zero-key proof (`docs/m4-device-setup-source.md`).
- **A fresh key is fresh.** The Android `withFreshDeviceSetupKey` refuses
  (`DeviceSetupKeyCollision`) unless the namespace was never written natively
  (revision `"0"`, which also excludes a destroyed one, refused at load), its
  image has no slot and no grace reference, and `fathom-keys` holds no grace
  handle of it; then the browser's own probe of rows and slots runs under its
  locks. As in the browser, a set-up that is not preserved leaves only the
  `deviceSetupIncarnation` stamp, so the id is never made again.
- **The stamp is native.** `deviceSetupIncarnation` is a vault slot
  (`NativeVault.kt` allows it); the value keystore is made after the first image
  load so it reads the stamp, as the browser one reads localStorage at start.
  After a removal the image keeps the stamp alone, with no grace reference.

Erasing a removed set-up's keys deletes every grace handle of the namespace (the
range `android-v1/<namespace>/…`), and the zero-key proof counts that range.

Tests: `platform/android/device-setup.test.ts`, which runs the contract
`platform/device-setup-vault.contract.ts` over its fake vault (fresh, existing, Busy,
collisions, the holder, a pending target removed over the image),
`NativeVaultTest` (the stamp slot), and the phone trial below.

The trial (`test/android-device/device-setup.spec.ts`, same set-up as the mode 2
trial) runs (a) a laptop browser as source and the phone app as target, (b) the
phone app, just added, as source and a second laptop browser as target, listing
the new device from the phone's own offer with no page restart, and (c) entries
both ways after each. Child device set-up stays refused in the app
(`NotSupported`, as on the desktop) until it has a trial of its own; adult set-up
is open. This is not a real-camera or real-signer pass. Two stand-ins, outside the app: the phone's camera is a start-up
script (added over the debug WebView's DevTools) answering `getUserMedia` with a
canvas stream of the source's code, and the phone's sign-in reaches a fixture
relay on the laptop where the spec answers NIP-46 as the test person (the page's
signer sockets are pointed there, which needs the page policy bypassed over
DevTools for the run; the sync Worker's own policy check is unchanged).

```sh
ANDROID_SERIAL=<phone> FATHOM_TRIAL_TLS=$TLS FATHOM_TRIAL_WEB=$WEB FATHOM_TRIAL_OUT=<evidence dir> \
  npx playwright test -c test/android-device/playwright.config.ts device-setup.spec.ts
```

A real-signer run (1 November 2026, public relays, My Signet test build, no CSP
bypass; a script pressed My Signet's buttons and fed the camera) showed what the
signer relay change settles. With My Signet serving, a phone with Fathom in front
gets its answers: Always on, the two minutes My Signet serves after approving a
connection, or its Bunker sheet's timed serving. With none of those, including with
My Signet merely open, its socket says "not listening (no active session)", no
answer comes, and finishing pauses after five minutes. Serving again answers the
request still in flight. So the screens name the step: in Signet, open Bunker and
turn on serving.

That run also showed a set-up screen closing when its page was hidden, so a phone
source closed its code when its own My Signet opened. Now a hidden page pauses an
adult's or a child's set-up for up to two minutes and draws no code or words (spec 02 §3;
`ui/setup/hidden-pause.ts`). The sign-in step is not limited: the two minutes start when the
code, words or input first exist while hidden. A guardian's child session still ends at once
(15 §3). A process killed while hidden leaves no cancel: a code or an unconfirmed hello is
retired by the next set-up action, and a confirmed set-up stays. That is tested in the browser
(a crashed renderer) and not yet on a phone.

## Recents and the screen

Android keeps a picture of the app for its recents list, and a person can screenshot it. Two things keep family data and a live set-up code out of that picture.

- **The whole app, Android 13 and later:** `MainActivity` calls `setRecentsScreenshotEnabled(false)` (API 33, in the compile SDK 36). Recents then holds no picture of any screen, so no screen's family data is in it. The person's own screenshots stay allowed, except on the screens below.
- **Set-up codes and check words, every version (26 and later):** the device set-up screens that show a set-up code (the source's QR, the new device's sign-in code) or its check words mark the window `FLAG_SECURE` while they do: the adult source (`DeviceSetupSource`), the new device (`DeviceSetupTarget`, `DeviceSetupPending`) and the child set-up pair (`ChildDeviceSetupSource`, `ChildDeviceSetupTarget`, which the app still refuses). Android shows a secure window blank in recents and refuses screenshots of it (the person's own screenshot of these screens was not tried here; `adb screencap` of one came back black). On Android 12 and earlier no other screen is covered: their recents picture still shows ordinary content.

The page asks through the `FathomScreen` plugin (`FathomScreenPlugin.kt`, `platform/android/screen.ts`; one method, `setSecure({ secure: boolean })`, from the bundled page's exact origin `https://localhost/`, on the UI thread; anything but a boolean is refused). Each of those screens runs `$effect(() => { if (!shown) return; return holdSecureScreen(); })` (`ui/setup/secure-screen.ts`): it holds the window from the moment the code or words exist, not from when they are drawn, because the page is hidden before the system takes the picture and the hidden-page pause only then stops drawing them. Holders are counted, so screens whose effects end and start in the same tick keep the window secure throughout; the flow awaits between some screens (`finishStoredDeviceSetup`), and there the window is clear for that moment. Native calls go one at a time in order. A failed call is tried once more and never stops the set-up; a window left different from what the holders want (a clear that failed twice would leave it secure app-wide) is tried again on a timer, at most 8 times, and whenever the page is shown or hidden, until they agree. The hold ends when the code or words are gone (a close, a timeout, a failure) or the screen is (navigating away, a lock). `FathomWebViewClient` also clears the flag when a page starts loading, for a reload or a crash that left it set. The 2 minutes a hidden set-up screen carries on for are unchanged. The comparison with `import.meta.env.VITE_FATHOM_TARGET` is inline, so the web and desktop builds hold nothing and carry none of this; `scripts/check-bundle.mjs` fails a web or desktop build that contains `FathomScreen` and an Android build that does not. Other screens that carry live secrets (the first-run sign-in code, the forgotten-lock screen, the child pairing code, the guardian invite link) are not marked secure: on Android 12 and earlier they show in recents.

The device list names an Android app "Android phone" and a desktop app "Desktop app" (`deviceInfo` in `ui/setup/device-info.ts` stores platform `android` or `desktop`, labels "Android" and "Linux desktop app", "Windows desktop app" or "macOS desktop app"); a fact stored as `web` before still reads "Web browser". A device added by the ceremony is still first listed by the source as "New device" on `web` (the source cannot know the new device's platform; `core/sync/device-setup-source-confirm-plan.ts`).

Tests: `ui/setup/secure-screen.test.ts` (set and clear, handover, order, failed calls, the target folding away), `ui/setup/secure-screen-wiring.test.ts` (each screen's hold, read from its source: the repository has no DOM test environment), `platform/android/screen.test.ts`, `ScreenRulesTest` (the argument and origin rules), `ui/setup/device-info.test.ts`. On a Pixel 8 (Android 17, SDK 37, debug build installed over the existing one, 2 November 2026): recents showed a blank card for Fathom from an ordinary screen and from the live set-up code, and the card was unchanged 35 seconds later; with the code up the window's flags (`dumpsys window`) held `SECURE`, and `adb screencap` of it was black; the flag was gone after Close, after Back without Close, and after a page reload with the code up. Not run on Android 12 or earlier (no such phone here), so the `FLAG_SECURE`-only path is shown on a version that also has the recents call; recents with `FLAG_SECURE` alone was not looked at. A set-up with a signer answering was not run: the code on the source screen was reached without one.

## Hardware Back

Capacitor with no App plugin does nothing with Back, so the activity used to close on every press (from Settings, from the evidence check, from anywhere), and Fathom locked behind it (trial 34, Pixel 8). A first fix walked the web view's history; that was wrong, because the history holds entries the layout is not showing (under the lock, the profile picker, the handover cover and the device set-up frame) and first-run or capture addresses that Back must not return to. Now the page decides and the phone follows.

- **The target.** `backTarget(url, shell)` (`ui/shell/back-target.ts`, pure) returns the in-app parent of the screen showing, or null. Null: the lock, the picker, the handover cover, a device set-up frame (any `covered` layout state), any bare route (`/setup/*`, and `/verify` with no profile open) and Today. Section roots (`/log`, `/plan`, `/calendar`, `/timeline`, `/settings`) go to `/`. `/settings/<page>` goes to `/settings`, and a page below one (`/settings/this-device/connect`, `/settings/family/add`) to that page. Calendar creation, capture and event detail return to the originating calendar view and date when present, otherwise to `/calendar`. Only a valid calendar page is accepted from the `from` query or saved history state. An event editor returns to the event with its occurrence and calendar target. Community event details and journal markers also return to their original calendar page when available. A new journal entry goes back to `/log`. An entry reached directly goes back to `/log`. Its editor returns to that entry, keeping the valid owner and calendar page. `/plan/…` goes to `/plan`, a project's form to the project (carrying `owner` and `from`), and an item opened from a calendar page (`from`, exactly a page `calendarHref` makes) back to that page. `/timeline?portfolio=…` goes to `/timeline`, its `&edit` to the portfolio, `?proof=<id>` to that portfolio, a bare `?proof` to `/timeline`; `/verify` with a profile open goes to `/timeline`. An address it does not know goes to `/`. A target is never a capture, set-up, pairing or first-run address.
- **The bridge.** `FathomBackPlugin` (`BackNavigation.kt`) owns a `BackGate`, an `OnBackPressedCallback` that is disabled at start and after every page load (`FathomWebViewClient.onPageStarted` resets it), so Android's own Back and predictive back apply until the page says otherwise. The layout (Android build only: `ui/shell/back-android.ts` is imported lazily, `platform/android/back.ts` is the plugin door, and `FathomBack` is a bundle-check marker) calls `setBackEnabled(enabled)` whenever `backTarget` changes between null and non-null (`ui/shell/back-control.ts`: on every navigation and every change of what the layout shows, one call at a time, in order, switched on only once the page is listening). While enabled a press is not Android's: it reaches the page as the plugin's `back` event, and the page opens `backTarget` of what is showing at that moment, with `goto(parent, { replaceState: true })`: a tap on a link to the parent, replacing the entry, so nothing the person left stays in the history. If there is no parent by then, the page switches Back off and the next press is Android's. The web view's history is never used. The page only switches it from the bundled origin, with exactly one boolean. Web and desktop builds do nothing with Back.
- **Other Back users.** With a modal dialog open, Back closes the topmost dialog as Cancel would, including on Today. It leaves the underlying page in place. Cancel on the pairing screen (`SignerAgain`) replaces its entry, so Back from This device is not a pairing.

Tests: `ui/shell/back-target.test.ts` (every rule, the null cases, never an action address), `ui/shell/back-control.test.ts` (the calls on transitions, a press, failures, the wiring read from source: the repository has no DOM test environment), `platform/android/back.test.ts`, `BackNavigationTest` (the real callback in a real `OnBackPressedDispatcher`: disabled is Android's, enabled hands the press to the page and not the system, and the one-boolean rule). Not run on a phone yet; the plugin's wiring to the activity is not covered by a JVM test. The phone checklist: Back on Settings > Model connections and on `/verify`, on the lock screen, on the handover cover, during a device set-up code, right after first run, and from Today.

## My Signet on the same phone

The app can sign in and sign through My Signet on the phone over NIP-55, when the published My Signet is installed. See `docs/m5-nip55.md`, which has the phone trial. It has not run on a phone.

## Debug builds

A debug build installs as `org.decented.fathom.debug`, beside a signed trial. Its
WebView can be inspected over adb (as its data already can, with `run-as`); a
release never can. Its network security config is the platform default, plus,
only when the build names one with `-PfathomDebugCa=<cert.pem>` (or
`FATHOM_DEBUG_CA`), one extra certificate under `debug-overrides`, trusted only
while the app is debuggable. The build copies only the `CERTIFICATE` blocks of that file and fails if it holds any `PRIVATE KEY` block or no certificate. Release builds carry no network security config.

## Mode 2 trial on a phone

`test/android-device/mode2.spec.ts` runs mode 2 between the debug app on a USB
phone and a browser device on the laptop: both stop at "Restore from a file", a
Node-made family binds the phone's device key, the browser restores it, lists the
phone and exports, the export is pushed to the phone's Download folder and
restored through Android's document picker, then an entry and a photo go each way
through two TLS relays and a Blossom server on the laptop, reached over
`adb reverse`. Test identities only (the test signer); app PIN 123456 if asked.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -keyout $TLS/key.pem -out $TLS/cert.pem -days 3 \
  -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1
FATHOM_TEST_BUILD=1 VITE_FATHOM_TEST_SIGNER=1 npm run build:android
./android/gradlew -p android -PfathomDebugCa=$TLS/cert.pem :app:assembleDebug
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
VITE_FATHOM_TEST_SIGNER=1 VITE_FATHOM_TARGET=web npm run build && cp -r build $WEB
ANDROID_SERIAL=<phone> FATHOM_TRIAL_TLS=$TLS FATHOM_TRIAL_WEB=$WEB FATHOM_TRIAL_OUT=<evidence dir> \
  npx playwright test -c test/android-device/playwright.config.ts mode2.spec.ts
```

`build:android` refuses a test-signer build unless `FATHOM_TEST_BUILD=1` says it
is a test build; it then checks that the fake signer is in it. Gradle refuses
to package that build as a release (`assembleRelease`, `bundleRelease`); the
debug build above is not checked.

The spec starts the app with its data cleared, removes its `adb reverse` rules
and the pushed file, and writes screenshots and `mode2-evidence.json` to the
evidence folder. Uninstall the debug app afterwards
(`adb uninstall org.decented.fathom.debug`).
