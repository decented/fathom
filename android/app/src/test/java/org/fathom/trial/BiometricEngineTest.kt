package org.fathom.trial

import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.security.keystore.KeyPermanentlyInvalidatedException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

/** The rules of Android biometrics, over a stand-in for the platform with real AES-GCM (docs/m5-android-biometrics.md). The real prompt and Keystore are the phone trial's. */
class BiometricEngineTest {
    private val ns = "fathom-parent"

    private fun allocate(type: Class<*>): Any {
        val field = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe"); field.isAccessible = true
        val unsafe = field.get(null)
        return unsafe.javaClass.getMethod("allocateInstance", Class::class.java).invoke(unsafe, type)!!
    }
    // android.jar's classes are stubs with constructors that throw; the check is on the real type.
    private fun invalidated() = allocate(KeyPermanentlyInvalidatedException::class.java) as KeyPermanentlyInvalidatedException

    private inner class Fake : BiometricPlatform {
        var availability = BiometricAvailability.READY
        val keys = linkedMapOf<String, SecretKey>()
        val dead = mutableSetOf<String>()
        var generateFailure: Exception? = null
        var finalFailure: Exception? = null
        var prompts = 0
        var ended = 0
        var answer: BiometricAnswer? = null
        var cipher: Cipher? = null
        /** Answer at once with a finger, or leave the prompt up. */
        var fingerAtOnce = true
        var failDelete = false
        override fun availability() = availability
        override fun generateKey(alias: String) {
            generateFailure?.let { throw it }
            keys[alias] = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        }
        private fun live(alias: String): SecretKey {
            if (alias in dead) throw invalidated()
            return keys[alias] ?: throw BiometricFailure(BIOMETRIC_INVALIDATED)
        }
        override fun encryptCipher(alias: String): Cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, live(alias)) }
        override fun decryptCipher(alias: String, iv: ByteArray): Cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, live(alias), GCMParameterSpec(128, iv)) }
        override fun aliases() = keys.keys.toList()
        override fun deleteKey(alias: String) { if (failDelete) throw IllegalStateException("no"); keys.remove(alias) }
        override fun prompt(cipher: Cipher, words: BiometricWords, answer: BiometricAnswer): () -> Unit {
            prompts++; this.answer = answer; this.cipher = cipher
            if (fingerAtOnce) answer.succeeded(cipher)
            return { ended++ }
        }
    }
    private class Holding<T> { var result: Result<T>? = null; var count = 0; fun take(value: Result<T>) { result = value; count++ } }
    /** The real codec, keeping every buffer of plain bytes that passes through it. */
    private class Recording : BiometricKeyCodec {
        val plain = mutableListOf<ByteArray>()
        var failText = false
        override fun text(plain: ByteArray): String {
            this.plain.add(plain)
            if (failText) throw IllegalStateException("no")
            return HexBiometricKeyCodec.text(plain)
        }
        override fun open(keyHex: String) = HexBiometricKeyCodec.open(keyHex).also { plain.add(it) }
    }
    private val words = BiometricWords("Confirm it's you", "Cancel")
    private val key = ByteArray(32) { (it + 1).toByte() }
    private var nextId = 0
    private fun engine(fake: Fake, bridge: BiometricKeyCodec = Recording(), admitted: (String, () -> Unit) -> Unit = { _, work -> work() }) =
        BiometricEngine(fake, admitted, bridge, { (++nextId).toString(16).padStart(32, 'a') })
    private fun code(result: Result<*>?) = (result!!.exceptionOrNull() as BiometricFailure).code

    private val keyHex = HexBiometricKeyCodec.text(key)
    /** The page's half of an enrolment. Returns (id, copy). */
    private fun enrol(engine: BiometricEngine, namespace: String = ns): Pair<String, String> {
        val held = Holding<Unit>()
        engine.enrolBegin(namespace, words, held::take)
        held.result!!.getOrThrow()
        return finish(engine, namespace)
    }
    private fun finish(engine: BiometricEngine, namespace: String = ns): Pair<String, String> = engine.enrolFinish(namespace, keyHex)
    private fun unwrap(engine: BiometricEngine, copy: Pair<String, String>, namespace: String = ns): Holding<String> {
        val held = Holding<String>()
        engine.unwrap(namespace, copy.first, copy.second, words, held::take)
        return held
    }
    private fun opened(held: Holding<String>): ByteArray = HexBiometricKeyCodec.open(held.result!!.getOrThrow())

    @Test fun theKeysFormOnTheBridgeIsLowercaseHexAndNothingElseIsRead() {
        assertEquals("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20", keyHex)
        assertArrayEquals(key, HexBiometricKeyCodec.open(keyHex))
        for (bad in listOf("", "ab", "ab".repeat(33), "AB".repeat(32), "zz".repeat(32))) {
            try { HexBiometricKeyCodec.open(bad); fail("Expected refusal") } catch (error: BiometricFailure) { assertEquals(BIOMETRIC_FAILED, error.code) }
        }
    }
    @Test fun aFingerMakesACopyAndAFingerOpensIt() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine)
        assertTrue(Regex("[a-f0-9]{32}").matches(copy.first)); assertTrue(Regex("[A-Za-z0-9+/]{80}").matches(copy.second))
        assertEquals(listOf(biometricAlias(ns, copy.first)), fake.aliases())
        val held = unwrap(engine, copy)
        assertArrayEquals(key, opened(held))
        assertEquals(2, fake.prompts); assertEquals(1, held.count)
    }
    @Test fun theCopyIsBoundToItsNamespaceAndItsKey() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine)
        val second = enrol(engine)
        val wrongKey = unwrap(engine, Pair(second.first, copy.second))
        assertEquals(BIOMETRIC_FAILED, code(wrongKey.result))
    }
    @Test fun everyPlainBufferIsZeroedOnTheWayOut() {
        val fake = Fake(); val bridge = Recording(); val engine = engine(fake, bridge)
        val copy = enrol(engine)
        val held = unwrap(engine, copy)
        assertArrayEquals(key, opened(held))
        assertEquals(2, bridge.plain.size)
        for (buffer in bridge.plain) assertTrue(buffer.all { it == 0.toByte() })
    }
    @Test fun aTextFormThatFailsStillZeroes() {
        val fake = Fake(); val bridge = Recording(); val engine = engine(fake, bridge)
        val copy = enrol(engine); bridge.plain.clear(); bridge.failText = true
        val held = unwrap(engine, copy)
        assertEquals(BIOMETRIC_FAILED, code(held.result))
        assertEquals(1, bridge.plain.size); assertTrue(bridge.plain[0].all { it == 0.toByte() })
    }
    @Test fun aKeyOfTheWrongSizeIsRefusedAndTheKeyGoes() {
        val fake = Fake(); val bridge = Recording(); val engine = engine(fake, bridge)
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        try { engine.enrolFinish(ns, "07".repeat(16)); fail("Expected refusal") } catch (error: BiometricFailure) { assertEquals(BIOMETRIC_FAILED, error.code) }
        assertTrue(fake.keys.isEmpty())
    }

    @Test fun aPromptEndingFallsBackAndAnEnrolmentLeavesNoKey() {
        for (code in listOf(BIOMETRIC_CANCELLED, BIOMETRIC_LOCKOUT, BIOMETRIC_NONE_ENROLLED, BIOMETRIC_NO_HARDWARE, BIOMETRIC_UNAVAILABLE, BIOMETRIC_FAILED)) {
            val fake = Fake(); fake.fingerAtOnce = false; val engine = engine(fake)
            val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
            assertNull(held.result); assertEquals(1, fake.keys.size)
            fake.answer!!.ended(code)
            assertEquals(code, code(held.result)); assertTrue(fake.keys.isEmpty())
            // Free again.
            fake.fingerAtOnce = true
            enrol(engine)
        }
    }
    @Test fun anUnlockThatEndsKeepsTheKey() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); fake.fingerAtOnce = false
        val held = unwrap(engine, copy)
        fake.answer!!.ended(BIOMETRIC_LOCKOUT)
        assertEquals(BIOMETRIC_LOCKOUT, code(held.result)); assertEquals(1, fake.keys.size)
    }
    @Test fun oneAnswerOnlyHoweverManyComeLate() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); fake.fingerAtOnce = false
        val held = unwrap(engine, copy)
        val answer = fake.answer!!
        answer.ended(BIOMETRIC_CANCELLED); answer.succeeded(fake.cipher!!); answer.ended(BIOMETRIC_LOCKOUT)
        assertEquals(1, held.count); assertEquals(BIOMETRIC_CANCELLED, code(held.result))
    }

    @Test fun onePromptAtATimeInTheWholeApp() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); fake.fingerAtOnce = false
        val first = unwrap(engine, copy)
        val second = unwrap(engine, copy)
        assertEquals(BIOMETRIC_BUSY, code(second.result)); assertNull(first.result)
        val third = Holding<Unit>(); engine.enrolBegin("fathom-other", words, third::take)
        assertEquals(BIOMETRIC_BUSY, code(third.result))
        assertEquals(biometricAliases(fake.aliases(), "fathom-other"), emptyList<String>())
        assertEquals(2, fake.prompts)
    }
    @Test fun aCancelSettlesAtOnceEndsThePromptAndALateFingerOpensNothing() {
        val fake = Fake(); val bridge = Recording(); val engine = engine(fake, bridge)
        val copy = enrol(engine); fake.fingerAtOnce = false; bridge.plain.clear(); fake.ended = 0
        val held = unwrap(engine, copy)
        val answer = fake.answer!!; val cipher = fake.cipher!!
        engine.cancel(ns)
        assertEquals(BIOMETRIC_CANCELLED, code(held.result)); assertEquals(1, fake.ended)
        answer.succeeded(cipher)
        assertEquals(1, held.count); assertTrue(bridge.plain.isEmpty())
        // The flight is over: the next one starts.
        fake.fingerAtOnce = true
        assertArrayEquals(key, opened(unwrap(engine, copy)))
    }
    @Test fun aCancelForAnotherProfileLeavesThisPromptAlone() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); fake.fingerAtOnce = false; fake.ended = 0
        val held = unwrap(engine, copy)
        engine.cancel("fathom-other")
        assertNull(held.result); assertEquals(0, fake.ended)
    }
    @Test fun leavingTheScreenEndsAnyPrompt() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); fake.fingerAtOnce = false; fake.ended = 0
        val held = unwrap(engine, copy)
        engine.cancelAny()
        assertEquals(BIOMETRIC_CANCELLED, code(held.result)); assertEquals(1, fake.ended)
        engine.cancelAny()
        assertEquals(1, held.count)
    }
    @Test fun aCancelDuringAnEnrolmentPromptDropsItsKeyAndALateFingerDoesNotWait() {
        val fake = Fake(); fake.fingerAtOnce = false; val engine = engine(fake)
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        val answer = fake.answer!!; val cipher = fake.cipher!!
        engine.cancel(ns)
        assertEquals(BIOMETRIC_CANCELLED, code(held.result)); assertTrue(fake.keys.isEmpty())
        answer.succeeded(cipher)
        assertEquals(1, held.count)
        try { engine.enrolFinish(ns, keyHex); fail("Expected refusal") } catch (error: BiometricFailure) { assertEquals(BIOMETRIC_FAILED, error.code) }
    }
    @Test fun aCancelAfterTheFingerDropsTheWaitingKey() {
        val fake = Fake(); val engine = engine(fake)
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        held.result!!.getOrThrow()
        engine.cancel(ns)
        assertTrue(fake.keys.isEmpty())
        try { finish(engine); fail("Expected refusal") } catch (error: BiometricFailure) { assertEquals(BIOMETRIC_FAILED, error.code) }
    }
    @Test fun anEnrolmentNeverFinishedHoldsNothingUp() {
        val fake = Fake(); val engine = engine(fake)
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        assertEquals(1, fake.keys.size)
        val copy = enrol(engine)
        assertEquals(listOf(biometricAlias(ns, copy.first)), fake.aliases())
    }
    @Test fun aFinishForAnotherNamespaceIsRefusedAndTheWaitingEnrolmentStands() {
        val fake = Fake(); val engine = engine(fake)
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        try { engine.enrolFinish("fathom-other", keyHex); fail("Expected refusal") } catch (error: BiometricFailure) { assertEquals(BIOMETRIC_FAILED, error.code) }
        held.result!!.getOrThrow(); assertNotNull(finish(engine))
    }

    @Test fun aNewEnrolmentKillsTheKeyBeforeAnyPrompt() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); val prompts = fake.prompts
        fake.dead.add(biometricAlias(ns, copy.first))
        assertEquals("invalidated", engine.status(ns, copy.first))
        val held = unwrap(engine, copy)
        assertEquals(BIOMETRIC_INVALIDATED, code(held.result)); assertEquals(prompts, fake.prompts)
        // Free again, and it doesn't take the phone's own state for the copy's.
        assertEquals("ready", engine.status(ns, null))
    }
    @Test fun aKeyGoneIsDead() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); fake.keys.clear()
        assertEquals("invalidated", engine.status(ns, copy.first))
        assertEquals(BIOMETRIC_INVALIDATED, code(unwrap(engine, copy).result))
    }
    @Test fun aKeyDeadOnlyAtTheFinalStepIsDead() {
        val failure = biometricKeyFailure(javax.crypto.IllegalBlockSizeException().apply { initCause(invalidated()) })
        assertEquals(BIOMETRIC_INVALIDATED, failure.code)
    }
    @Test fun onlyAKeyThatSaysSoIsDead() {
        assertEquals(BIOMETRIC_INVALIDATED, biometricKeyFailure(invalidated()).code)
        assertEquals(BIOMETRIC_INVALIDATED, biometricKeyFailure(UnrecoverableKeyException("unusable")).code)
        // The provider wraps a keystore error that may pass, with that error as its cause: that clears nothing.
        assertEquals(BIOMETRIC_FAILED, biometricKeyFailure(UnrecoverableKeyException("wrapped").apply { initCause(java.security.KeyStoreException("system")) }).code)
        assertEquals(BIOMETRIC_FAILED, biometricKeyFailure(java.security.ProviderException("transient")).code)
        assertEquals(BIOMETRIC_FAILED, biometricKeyFailure(java.security.InvalidKeyException("transient")).code)
        assertEquals(BIOMETRIC_FAILED, biometricKeyFailure(AEADBadTagException("tag")).code)
        assertEquals(BIOMETRIC_LOCKOUT, biometricKeyFailure(BiometricFailure(BIOMETRIC_LOCKOUT)).code)
    }
    @Test fun aFailureForNowLeavesTheStatusToThePhone() {
        val fake = object : BiometricPlatform by Fake() { override fun encryptCipher(alias: String): Cipher = throw java.security.ProviderException("transient"); override fun availability() = BiometricAvailability.READY }
        assertEquals("ready", engine2(fake).status(ns, "a".repeat(32)))
    }
    private fun engine2(platform: BiometricPlatform) = BiometricEngine(platform, { _, work -> work() })

    @Test fun nothingEnrolledAtTheKeyIsNoneEnrolled() {
        val fake = Fake(); val engine = engine(fake)
        for (failure in listOf(java.security.InvalidAlgorithmParameterException("At least one biometric must be enrolled"), IllegalStateException("At least one biometric must be enrolled"))) {
            fake.generateFailure = failure
            val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
            assertEquals(BIOMETRIC_NONE_ENROLLED, code(held.result)); assertEquals(0, fake.prompts); assertTrue(fake.keys.isEmpty())
        }
        fake.generateFailure = java.security.ProviderException("system")
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        assertEquals(BIOMETRIC_FAILED, code(held.result))
    }
    @Test fun aDestroyedNamespaceMakesNoKey() {
        val fake = Fake(); val engine = engine(fake, Recording()) { _, _ -> throw VaultFailure("Destroyed") }
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        assertEquals("Destroyed", (held.result!!.exceptionOrNull() as VaultFailure).code)
        assertTrue(fake.keys.isEmpty()); assertEquals(0, fake.prompts)
        // And it holds nothing up: the flight is over.
        val after = Holding<Unit>(); BiometricEngine(fake, { _, work -> work() }, Recording(), { "b".repeat(32) }).enrolBegin(ns, words, after::take)
        assertNotNull(after.result!!.getOrThrow())
    }
    @Test fun badInputIsRefusedBeforeAnything() {
        val fake = Fake(); val engine = engine(fake)
        val copy = enrol(engine); val prompts = fake.prompts
        for ((namespace, id, wrapped) in listOf(Triple("nope", copy.first, copy.second), Triple(ns, "x", copy.second), Triple(ns, copy.first, "short"))) {
            val held = unwrap(engine, Pair(id, wrapped), namespace)
            assertEquals(BIOMETRIC_FAILED, code(held.result))
        }
        assertEquals(prompts, fake.prompts)
    }

    @Test fun forgetKeepsWhatItIsToldAndAnEnrolmentUnderWayAndNoOtherProfile() {
        val fake = Fake(); val engine = engine(fake)
        val a = enrol(engine); val b = enrol(engine); val other = enrol(engine, "fathom-parent-2")
        engine.forget(ns, b.first)
        assertEquals(listOf(biometricAlias(ns, b.first), biometricAlias("fathom-parent-2", other.first)), fake.aliases())
        assertFalse(fake.keys.containsKey(biometricAlias(ns, a.first)))
        val held = Holding<Unit>(); engine.enrolBegin(ns, words, held::take)
        engine.forget(ns, null)
        assertEquals(2, fake.aliases().size)
        held.result!!.getOrThrow(); assertNotNull(finish(engine))
    }
    @Test fun aForgetThatFailsSaysSo() {
        val fake = Fake(); val engine = engine(fake); enrol(engine); fake.failDelete = true
        try { engine.forget(ns, null); fail("Expected refusal") } catch (error: BiometricFailure) { assertEquals(BIOMETRIC_FAILED, error.code) }
    }
    @Test fun aNamespacesKeysAreItsOwn() {
        val all = listOf(biometricAlias("fathom-a", "1"), biometricAlias("fathom-a-b", "2"), "fathom-native-vault-v1:fathom-a")
        assertEquals(listOf(biometricAlias("fathom-a", "1")), biometricAliases(all, "fathom-a"))
    }

    @Test fun whatEachAndroidVersionCanSay() {
        // No system prompt below 9.
        assertEquals(BiometricAvailability.NO_HARDWARE, biometricAvailabilityFrom(26, null, true))
        assertEquals(BiometricAvailability.NO_HARDWARE, biometricAvailabilityFrom(27, null, true))
        // 9 has no manager: the feature, then a try.
        assertEquals(BiometricAvailability.UNKNOWN, biometricAvailabilityFrom(28, null, true))
        assertEquals(BiometricAvailability.NO_HARDWARE, biometricAvailabilityFrom(28, null, false))
        for (sdk in listOf(29, 30, 34, 36)) {
            assertEquals(BiometricAvailability.READY, biometricAvailabilityFrom(sdk, BiometricManager.BIOMETRIC_SUCCESS, false))
            assertEquals(BiometricAvailability.NONE_ENROLLED, biometricAvailabilityFrom(sdk, BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED, false))
            assertEquals(BiometricAvailability.NO_HARDWARE, biometricAvailabilityFrom(sdk, BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE, false))
            assertEquals(BiometricAvailability.UNAVAILABLE, biometricAvailabilityFrom(sdk, BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE, false))
            assertEquals(BiometricAvailability.UNAVAILABLE, biometricAvailabilityFrom(sdk, 15, false))
        }
    }
    @Test fun android9AsksByTrying() {
        val fake = Fake(); fake.availability = BiometricAvailability.UNKNOWN
        assertEquals("ready", engine(fake).status(ns, null))
    }
    @Test fun everyStatusHasItsWord() {
        val fake = Fake(); val engine = engine(fake)
        for ((availability, word) in listOf(BiometricAvailability.READY to "ready", BiometricAvailability.NONE_ENROLLED to "none-enrolled", BiometricAvailability.NO_HARDWARE to "no-hardware", BiometricAvailability.UNAVAILABLE to "unavailable")) {
            fake.availability = availability
            assertEquals(word, engine.status(ns, null))
        }
    }
    @Test fun keyAndPromptRulesChangeAtAndroid11() {
        for (sdk in listOf(26, 27, 28, 29)) { assertEquals(BiometricKeyRule.VALIDITY_MINUS_ONE, biometricKeyRule(sdk)); assertFalse(biometricPromptNamesAuthenticators(sdk)) }
        for (sdk in listOf(30, 31, 34, 36)) { assertEquals(BiometricKeyRule.PARAMETERS, biometricKeyRule(sdk)); assertTrue(biometricPromptNamesAuthenticators(sdk)) }
    }
    // A code check on the file itself: android.jar's builder is a stub that throws, so the parameters can only run on a phone. `biometricKeyRule` above says which branch each version takes.
    @Test fun theKeyWantsAStrongBiometricForEveryUseAndDiesOnEnrolment() {
        val source = File("src/main/java/org/fathom/trial/BiometricAndroid.kt").readText()
        for (line in listOf(
            ".setUserAuthenticationRequired(true)",
            ".setInvalidatedByBiometricEnrollment(true)",
            "builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)",
            "builder.setUserAuthenticationValidityDurationSeconds(-1)",
            ".setBlockModes(KeyProperties.BLOCK_MODE_GCM)",
            ".setKeySize(256)",
            "builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)",
        )) assertTrue(line, source.contains(line))
        assertFalse(source.contains("DEVICE_CREDENTIAL")); assertFalse(source.contains("AUTH_DEVICE_CREDENTIAL"))
        assertFalse(source.contains("setInvalidatedByBiometricEnrollment(false)"))
    }
    @Test fun whatEachPromptEndingMeans() {
        for (code in listOf(BiometricPrompt.BIOMETRIC_ERROR_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT)) assertEquals(BIOMETRIC_CANCELLED, biometricPromptFailure(code))
        for (code in listOf(BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT, BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT)) assertEquals(BIOMETRIC_LOCKOUT, biometricPromptFailure(code))
        assertEquals(BIOMETRIC_NONE_ENROLLED, biometricPromptFailure(BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS))
        assertEquals(BIOMETRIC_NO_HARDWARE, biometricPromptFailure(BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT))
        assertEquals(BIOMETRIC_UNAVAILABLE, biometricPromptFailure(BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE))
        for (code in listOf(BiometricPrompt.BIOMETRIC_ERROR_UNABLE_TO_PROCESS, BiometricPrompt.BIOMETRIC_ERROR_NO_SPACE, BiometricPrompt.BIOMETRIC_ERROR_VENDOR, 15, 999)) assertEquals(BIOMETRIC_FAILED, biometricPromptFailure(code))
    }
    @Test fun noFailureSaysKeyLostOrCorrupt() {
        val all = listOf(BIOMETRIC_CANCELLED, BIOMETRIC_LOCKOUT, BIOMETRIC_INVALIDATED, BIOMETRIC_NONE_ENROLLED, BIOMETRIC_NO_HARDWARE, BIOMETRIC_UNAVAILABLE, BIOMETRIC_BUSY, BIOMETRIC_FAILED)
        assertFalse(all.contains("KeyLost")); assertFalse(all.contains("Corrupt"))
    }
    @Test fun theManifestAsksForTheSystemPromptAndNothingOlder() {
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertTrue(manifest.contains("android.permission.USE_BIOMETRIC"))
        assertFalse(manifest.contains("USE_FINGERPRINT"))
        // A rotation doesn't rebuild the activity under a prompt.
        assertTrue(Regex("configChanges=\"[^\"]*orientation[^\"]*screenSize").containsMatchIn(manifest))
    }
}
