# Android biometrics (M5 task 7)

Spec 15 §4, 14 §4. Unlock by finger or face on Android 9 and later. The PIN or passphrase is always kept. Not run on a phone: see "The phone trial".

## What is stored

A copy of the profile key, sealed by a second Android Keystore key that only a strong biometric can use, in the image's existing slots:

- `biometric.credentialId`: 32 hex characters, naming the key `fathom-biometric-v1:<namespace>:<id>`.
- `biometric.encryptedKey`: base64 of IV (12), key (32) and tag (16). AAD `fathom-biometric-v1|<namespace>|<id>`.

The image holding them is sealed as ever by the vault key. keystore-kit's WebAuthn path isn't used, and `method` stays `pin`. Each enrolment makes a new key, so a kill at any step leaves the old pair or the new pair whole; a key no image names opens nothing and is swept later.

## The store (`platform/android/keystore.ts`)

No lock is held across a prompt, which can sit for a minute. Each step takes the vault lock for itself, over the image as it then is.

| Event | What happens |
|---|---|
| Turn on | Needs an open profile, a `pin.encryptedKey` slot and a method other than grace, else `needs-pin` with no prompt. Needs the current PIN or passphrase, for the reason turning the lock off does: a finger on an open app left on a table must not gain lasting access. It is read and never rewritten, and a wrong one is `wrong` with no prompt and nothing written. Prompt next; only after the finger is a copy of the key made. The commit checks eligibility again on the image of the moment. |
| Unlock | Reads the copy, prompts, opens the answer, and under the vault lock checks that the copy is still the image's before `unlockWithKey`. |
| Cancel | False. Copy kept. Nothing said on the lock screen. |
| Failed finger | The prompt says so itself and stays up. Not an event here. |
| Lockout | False. Copy kept. Words of its own. Any other prompt failure: false, copy kept, the general words. |
| New enrolment, every finger or face removed, or screen lock removed (`BiometricInvalidated`) | False. The copy goes from the image, then the key. Said once. `biometricAvailable()` finds it too, so the lock screen says so before anyone taps. Only the slots go: the PIN's wrap is untouched, so the profile key hasn't moved. |
| No hardware, or Android below 9 | Not offered. |
| Nothing enrolled | With no copy, offered, so turning it on can say why not. With a copy, removing every finger kills the key, so it is the row above: the copy goes, said once. That rests on Android's reference for `setInvalidatedByBiometricEnrollment` and `setUserAuthenticationRequired` ("when a new biometric is enrolled, or when all existing biometrics are deleted"), read online on 2026-11-04 and not run. Should a key still answer on some phone, it isn't offered and the copy stays. |
| PIN change | Copy kept: it's the same key. |
| PIN off | The value keystore takes the slots out first, so the commit that stores grace never holds a copy. Then the key. Biometrics can't exist without a PIN. |
| A new PIN over a lock (a guardian's reset, no current PIN asked) | Copy goes in the same commit. A refused secret keeps it. The browser does the same with its WebAuthn wrap: it has no single commit, so the wrap goes first and a stop before the new PIN lands leaves the old PIN opening the key. |
| Turn biometrics off | Slots, then the key. The PIN stays. |
| The lock is mandatory (`lockRequired`: a child's profile on this device, 15 §3) | PIN only, by the owner's ruling, on Android and in the browser. Turning on is refused. A copy held goes through the same removal as turning it off, when the row next reaches a lock screen or Settings, and that screen says why, once. So the row is the durable record: a kill before the drop, during it or after it leaves the PIN's wrap as it was, and the next open finishes it. A drop that fails offers nothing, says nothing and is tried again. An unlock by finger is refused on the row as it now is, whatever the screen last read. The row is read again after the finger too: if another tab's add-child made the lock mandatory while the prompt was up, the store is locked again (its key zeroed), the open ends in `needs-pin`, and the PIN opens as before. Removing the last child lets it be turned on again; the copy doesn't come back by itself. |
| Profile removed | Shell's `destroy` removes the biometric keys with the vault key, tombstone first, and finishes after a kill. |
| Lock, during a prompt | The prompt is ended. `Locked`. A late answer is never opened. During an enrolment the key is never sent. |
| Two calls at once | One prompt. A call after a lock waits for the prompt that lock ended, then asks again. |
| Another profile's prompt up | `BiometricBusy`: false, the general words. |
| App killed during a prompt | Nothing is pending anywhere but a key no image names. The next enrolment or the removal sweeps it. |

None of the native refusals is `KeyLost` or `Corrupt`, which carry the authority to destroy a profile. A biometric failure never speaks for the PIN or the image. A `KeyLost` from the vault load is still `KeyLost`.

A removal of an old key that fails changes no answer: the image no longer names it. A commit that may have landed (`StorageUncertain`) keeps the new key, since the image may name it, and poisons the store as for any commit.

## The bridge

The profile key crosses the bridge as lowercase hex (`keyHex`), for one call and only after a finger, which is the plain form the PIN paths already hold it in (keystore-kit takes and returns the key as a hex string). `enrolBegin` carries no key and answers nothing. Capacitor's logging is `none` (`capacitor.config.json`), so no call is logged, and a test holds that setting.

So the key is in a string on both sides for the length of the call, and a string can't be zeroed. The byte buffers either side of it are: `keyForBridge` and `keyFromBridge` on the page, `BiometricKeyCodec` in Kotlin, and each is zeroed on every path.

What this doesn't do: stop code already running in the app's process or the page. Those can read the strings and the buffers while they're live.

An answer that isn't a whole key is `BiometricFailed`, which speaks for the biometric step alone. Any error from that step reaches the PIN with the general words and never the failed screen. Only a lock, a removal, a lost key or a poisoned store speak for themselves.

## The screens

`keyProbe` (`ui/shell/controller.ts`) gives the lock screen whether to offer biometrics and `takeBiometricStop()`, told once. `biometricEnabled` is read again after `biometricAvailable`, because asking can find the copy dead and remove it. With no copy the provider isn't asked, so the browser's stays cold. It takes the profile's row as it now is, and while the lock is mandatory it drops a copy and offers nothing.

| Stop | Lock screen |
|---|---|
| `cancelled` | Nothing. The person chose it. |
| `lockout` | "Too many tries with biometrics. Use your PIN instead." |
| `changed` | That the phone's fingerprints or faces changed, that it has been turned off, to use the PIN, and that Settings can turn it on again. Shown with or without a try. |
| `required` | That it has been turned off because a child now has a profile on this device and this profile holds their keys, and to use the PIN or passphrase. Shown as the lock screen comes up, once. |
| `failed`, or none | The existing "Biometric unlock did not work. Use your PIN instead." |

Settings (`AppLock.svelte`) offers turning it on and off, and says that anyone whose fingerprint or face is on the phone can open the profile with it. In the browser, where a device's own screen lock may answer too, it says instead that anyone who can pass the device's own check may be able to, with no mention of a phone. While the lock is mandatory neither sentence shows, turning on isn't offered, and one sentence says why ("Unlocking with biometrics is not offered here, because a child has a profile on this device and this profile holds their keys. Use your PIN or passphrase."). If a copy was dropped while the screen was open, it says that instead, once. Turning it on asks for the current PIN or passphrase in a form of its own, and only then for a finger, in the browser too. It says why not when nothing is enrolled, or on lockout. Turning it off asks for nothing, since it only takes a way in away. Whether it says on is the store's word, read again as any lock form closes and whenever the row's lock changes, so turning the lock off and setting it again shows off. A child's profile is offered neither unless a guardian has let that child change their own lock (15 §3), in the browser too.

A prompt title and button come from the messages file through `androidKeyStoreFactory({ biometricWords })`.

## The native side

- `BiometricEngine.kt`: the rules, with no Android type in its state. One prompt at a time in the whole app (the app is one `singleTask` activity with one page), and a second is `BiometricBusy`. An enrolment that has had its finger and was never finished (a page reloaded under it) gives way to the next. A cancel settles at once, and an answer that comes late finds nothing. Below API 30 the rules differ where the table says. `forget` spares an enrolment under way, whose commit decides for itself.
- `BiometricAndroid.kt`: the second key and the system prompt. Nothing in this file has run yet.
- `FathomVaultPlugin.kt`: the calls, checked against the bundled origin like the vault's. No activity result is started, so Capacitor saves none of their options in instance state (`Bridge.saveInstanceState`, read in `@capacitor/android`), which matters now that `biometricEnrolFinish` holds the key in plain hex. Leaving the screen (`handleOnStop`) and `handleOnDestroy` end any prompt, which tells the page it was cancelled.
- `NativeVault.kt`: `removeAlias` takes the namespace's biometric keys with the vault key, so the tombstone rule covers them: `Destroyed` is said only when they're gone too, and a kill is finished by the next load. `admitted` runs key generation under the vault's monitor, so a key can't be made after a removal has swept.

| Android | The key | The prompt | Can it be offered? |
|---|---|---|---|
| 8, 8.1 (API 26, 27) | not made | no system prompt | No. The PIN is the only way. |
| 9 (28) | validity -1 | no authenticators named | The hardware feature, then a try: no enrolment shows when the key is made |
| 10 (29) | validity -1 | no authenticators named | `canAuthenticate()` |
| 11 and later (30+) | `setUserAuthenticationParameters(0, AUTH_BIOMETRIC_STRONG)` | `BIOMETRIC_STRONG` | `canAuthenticate(BIOMETRIC_STRONG)` |

Below API 30 a prompt with a crypto object can only be satisfied by a biometric that can authorise the key. One that can't ends in a cipher that fails: `BiometricFailed`, then the PIN.

A key says it's dead at `Cipher.init` (`KeyPermanentlyInvalidatedException`), at `doFinal` as a cause, by being gone (some versions delete such a key with the screen lock), or by an `UnrecoverableKeyException` with no cause. As for the vault key, one with a cause is a keystore error that may pass: it clears nothing, and the copy stays.

Rotation: the manifest's `configChanges` holds the activity through it, so nothing is lost under a prompt. A system prompt isn't the app's window. A process killed under a prompt loses the call, and the page that asked is gone with it.

## Evidence

Stated apart, as for the other M5 tasks.

- Local tests with fakes: `platform/android/keystore-biometric.test.ts` (the real value keystore and image rules, a stand-in native side with real AES-GCM), `biometric.test.ts`, `bridge.test.ts`, `ui/shell/controller.test.ts`, `ui/settings/applock.test.ts`.
- Local stand-in: `BiometricEngineTest.kt` run over a fake platform with real JCE, and the Android files compiled against `android.jar` with cached kotlinc and JUnit.
- Code checks, read from the source and not run: the Keystore key's parameters in `BiometricAndroid.kt` (per use, strong only, invalidated on enrolment), since `android.jar`'s builder is a stub; and the wiring in `AppLock.svelte` and `root.ts`, since the repository has no DOM test environment (`applock-screen.test.ts`). The rules those lines call are local tests with fakes.
- From the docs, not run: what removing every finger does to the key.
- Not run: the phone. So the real Keystore's behaviour and the real prompt are unproven. `BiometricAndroid.kt` and the plugin methods are traced by reading only.

## The phone trial (owed; not run)

One phone with a fingerprint, on Android 11 or later, ideally a Pixel 8. A test profile, PIN 123456. Build with `npm run apk:trial` or as a debug build.

1. Settings, This device: set the PIN. "Unlock with biometrics too" and the "anyone" sentence show. Tap it: a form asks for the current PIN. A wrong one says so, and no prompt comes. Type 123456, and give a finger. "Unlocking with biometrics is on."
2. Lock (background past the timeout, or restart the app). "Use biometrics", then a finger: the app opens, with its data. Repeat a few times. This step is what would show two assumptions false: that a system prompt doesn't stop the activity (if it did, `handleOnStop` would end every prompt at once, and the prompt would flash and go, as if cancelled), and that the Keystore operation `status` opens and never finishes on each lock screen is harmlessly pruned (if not, a surprise general failure after several rounds).
3. Lock again, "Use biometrics", then the prompt's Cancel: back on the lock screen with no error line, and the PIN opens.
4. A wrong finger: the prompt says so itself and stays up. Keep going until it locks out: "Too many tries with biometrics. Use your PIN instead." The PIN opens.
5. Rotate during the prompt. Then press Home during the prompt, and return: the PIN field, no stuck prompt, and it can be tried again.
6. Leave a prompt up past the lock timeout, in the background: locked, and nothing opens.
7. Add a new fingerprint in the phone's settings. Back in Fathom: the lock screen says the fingerprints or faces changed, once, with no button. The PIN opens. Settings offers turning it on again, and doing so works.
8. Remove every fingerprint. Android's reference says this kills the key (from the docs, not run), so expect what step 7 shows: the lock screen says the fingerprints or faces changed, once, with no button, and the PIN opens. Then Settings offers it, and turning it on says none is set up. Record it if the phone differs: a key that survives would mean no button, no words, and the copy kept.
9. Change the PIN: the finger still opens, the old PIN doesn't. Turn the lock off: the button goes, grace opens. Set a PIN again: biometrics stay off.
10. Remove the profile with a copy present. `adb logcat` shows no failure, and a new profile isn't offered the old copy.
11. Android 9 or 10, if one can be found: steps 1 to 3 and 7. Android 8: no offer anywhere, and the PIN works. An emulator's fake fingerprint (`adb -e emu finger touch 1`) is emulator evidence, never a phone run.
12. Any failure in the biometric step reads as the general words, then the PIN, never the failed screen. A cancelled prompt in step 3 and a lockout in step 4 are the endings a person can bring about; the rest are local tests with fakes.

13. A mandatory lock: with biometrics on, add a child's profile on this device. Lock. The lock screen says why it has been turned off, once, with no button, and the PIN opens. Settings offers no turning on and says why. Remove the child's profile: turning on is offered again, asks for the PIN, and works.

Record for each step what was seen, and any step where words differ from the above.
