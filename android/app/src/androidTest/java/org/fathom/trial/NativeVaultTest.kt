package org.fathom.trial

import android.content.Context
import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.SecretKey

@RunWith(AndroidJUnit4::class)
class NativeVaultTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private fun namespace() = "fathom-test_" + UUID.randomUUID().toString().replace("-", "")
    private fun slots(namespace: String) = JSONObject().put("$namespace.method", "pin").put("$namespace.pin.encryptedKey", "fixture_ciphertext_not_a_live_key")
    private fun expectFailure(code: String, action: () -> Unit) {
        try { action(); fail("Expected refusal") }
        catch (error: VaultFailure) { assertEquals(code, error.code) }
    }
    private fun keys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun prefs() = context.getSharedPreferences(NativeVault.PREFERENCES, Context.MODE_PRIVATE)

    @Test fun aDestroyTakesTheBiometricKeysWithTheVaultKeyAndNoOtherProfiles() {
        val namespace = namespace(); val other = namespace(); val vault = NativeVault(context)
        fun plainKey(alias: String) = javax.crypto.KeyGenerator.getInstance("AES", "AndroidKeyStore").apply {
            init(android.security.keystore.KeyGenParameterSpec.Builder(alias, android.security.keystore.KeyProperties.PURPOSE_ENCRYPT)
                .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
        val revision = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val mine = biometricAlias(namespace, "a".repeat(32)); val theirs = biometricAlias(other, "b".repeat(32))
        plainKey(mine); plainKey(theirs)
        vault.destroy(namespace, revision)
        assertFalse(keys().containsAlias(mine)); assertTrue(keys().containsAlias(theirs))
        keys().deleteEntry(theirs)
        expectFailure("Destroyed") { vault.admitted(namespace) { fail("A destroyed namespace admits nothing") } }
    }

    @Test fun wrapsAndReopensWithANonExportableAndroidKey() {
        val namespace = namespace(); val vault = NativeVault(context)
        val revision = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val key = keys().getKey(NativeVault.alias(namespace), null)
        assertEquals("AES", key.algorithm); assertNull(key.encoded)
        val encoded = prefs().getString(namespace, null)!!
        assertTrue(encoded.startsWith("v2.$revision.")); assertFalse(encoded.contains("fixture_ciphertext")); assertFalse(encoded.contains("encryptedKey"))
        val reopened = NativeVault(context).load(namespace)
        assertEquals(revision, reopened.getString("revision"))
        assertEquals("fixture_ciphertext_not_a_live_key", reopened.getJSONObject("slots").getString("$namespace.pin.encryptedKey"))
        vault.destroy(namespace, revision)
    }
    @Test fun freshNoncesAndStaleRevisionRefusal() {
        val namespace = namespace(); val vault = NativeVault(context)
        val first = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val original = prefs().getString(namespace, null)
        val second = vault.commit(namespace, first, slots(namespace), JSONObject.NULL)
        assertNotEquals(first, second); assertNotEquals(original, prefs().getString(namespace, null))
        expectFailure("Busy") { vault.commit(namespace, first, slots(namespace), JSONObject.NULL) }
        assertEquals(second, vault.load(namespace).getString("revision")); vault.destroy(namespace, second)
    }
    @Test fun missingAndroidKeyNeverRegeneratesOverProtectedData() {
        val namespace = namespace(); val vault = NativeVault(context)
        val revision = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        keys().deleteEntry(NativeVault.alias(namespace))
        val original = prefs().getString(namespace, null)
        expectFailure("KeyLost") { vault.load(namespace) }
        expectFailure("KeyLost") { vault.commit(namespace, revision, slots(namespace), JSONObject.NULL) }
        assertFalse(keys().containsAlias(NativeVault.alias(namespace))); assertEquals(original, prefs().getString(namespace, null))
        prefs().edit().remove(namespace).commit()
    }
    @Test fun authenticatesNamespaceEvenWithTheCorrectKey() {
        val namespace = namespace(); val vault = NativeVault(context)
        vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val key = keys().getKey(NativeVault.alias(namespace), null) as SecretKey
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key)
            updateAAD("fathom-native-vault-v1|fathom-other|snapshot".toByteArray())
        }
        val encoded = "v1." + Base64.encodeToString(cipher.iv + cipher.doFinal("{}".toByteArray()), Base64.NO_WRAP)
        assertTrue(prefs().edit().putString(namespace, encoded).commit())
        expectFailure("Corrupt") { vault.load(namespace) }
        keys().deleteEntry(NativeVault.alias(namespace)); prefs().edit().remove(namespace).commit()
    }
    @Test fun rejectsDamagedCiphertextWithoutWriting() {
        val namespace = namespace(); val vault = NativeVault(context)
        val revision = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val original = prefs().getString(namespace, null)!!
        val bytes = Base64.decode(original.substring(36), Base64.NO_WRAP); bytes[bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
        val damaged = original.substring(0, 36) + Base64.encodeToString(bytes, Base64.NO_WRAP)
        prefs().edit().putString(namespace, damaged).commit()
        expectFailure("Corrupt") { vault.load(namespace) }
        expectFailure("Corrupt") { vault.commit(namespace, revision, slots(namespace), JSONObject.NULL) }
        assertEquals(damaged, prefs().getString(namespace, null))
        keys().deleteEntry(NativeVault.alias(namespace)); prefs().edit().remove(namespace).commit()
    }
    @Test fun aBodyOfTheWrongLengthIsCorrupt() {
        val namespace = namespace(); val vault = NativeVault(context)
        vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val original = prefs().getString(namespace, null)!!
        val bytes = Base64.decode(original.substring(36), Base64.NO_WRAP)
        for (body in listOf(bytes.copyOf(bytes.size - 1), bytes.copyOf(bytes.size - 7), bytes + ByteArray(1), bytes + ByteArray(33), bytes.copyOf(28), bytes.copyOf(12))) {
            assertTrue(prefs().edit().putString(namespace, original.substring(0, 36) + Base64.encodeToString(body, Base64.NO_WRAP)).commit())
            expectFailure("Corrupt") { vault.load(namespace) }
        }
        keys().deleteEntry(NativeVault.alias(namespace)); prefs().edit().remove(namespace).commit()
    }
    /** A 4a trial image: v1, the revision only inside, AAD bound to the namespace alone. */
    private fun sealV1(namespace: String, revision: String): String {
        val key = keys().getKey(NativeVault.alias(namespace), null) as SecretKey
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key); updateAAD("fathom-native-vault-v1|$namespace|snapshot".toByteArray()) }
        val plain = JSONObject().put("revision", revision).put("slots", slots(namespace)).put("grace", JSONObject.NULL).toString().toByteArray()
        return "v1." + Base64.encodeToString(cipher.iv + cipher.doFinal(plain), Base64.NO_WRAP)
    }
    @Test fun theHeaderRevisionIsBoundByTheAad() {
        val namespace = namespace(); val vault = NativeVault(context)
        val revision = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val encoded = prefs().getString(namespace, null)!!
        val other = UUID.randomUUID().toString().replace("-", "")
        assertTrue(prefs().edit().putString(namespace, "v2.$other." + encoded.substring(36)).commit())
        expectFailure("Corrupt") { vault.load(namespace) }
        assertTrue(prefs().edit().putString(namespace, encoded).commit())
        assertEquals(revision, vault.load(namespace).getString("revision")); vault.destroy(namespace, revision)
    }
    @Test fun readsTrialV1ImagesAndRewritesThemAsV2OnCommit() {
        val namespace = namespace(); val vault = NativeVault(context)
        vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        val old = UUID.randomUUID().toString().replace("-", "")
        assertTrue(prefs().edit().putString(namespace, sealV1(namespace, old)).commit())
        assertEquals(old, vault.load(namespace).getString("revision"))
        // Load never writes: the v1 image stays until the next commit.
        assertTrue(prefs().getString(namespace, null)!!.startsWith("v1."))
        val next = vault.commit(namespace, old, slots(namespace), JSONObject.NULL)
        assertTrue(prefs().getString(namespace, null)!!.startsWith("v2.$next."))
        assertEquals(next, NativeVault(context).load(namespace).getString("revision")); vault.destroy(namespace, next)
    }
    @Test fun destroysAKeyLostProfileByItsHeaderOrAsUnopenable() {
        // By the header revision, without the key.
        val first = namespace(); val vault = NativeVault(context)
        val revision = vault.commit(first, "0", slots(first), JSONObject.NULL)
        keys().deleteEntry(NativeVault.alias(first))
        expectFailure("KeyLost") { vault.load(first) }
        expectFailure("Busy") { vault.destroy(first, "0") }
        expectFailure("Busy") { vault.destroy(first, UUID.randomUUID().toString().replace("-", "")) }
        vault.destroy(first, revision)
        assertFalse(prefs().contains(first)); expectFailure("Destroyed") { NativeVault(context).load(first) }
        // As unopenable: only while it still will not open.
        val second = namespace()
        val kept = vault.commit(second, "0", slots(second), JSONObject.NULL)
        expectFailure("Busy") { vault.destroy(second, null) }
        assertEquals(kept, vault.load(second).getString("revision"))
        keys().deleteEntry(NativeVault.alias(second))
        vault.destroy(second, null)
        assertFalse(prefs().contains(second)); assertFalse(keys().containsAlias(NativeVault.alias(second)))
        expectFailure("Destroyed") { vault.load(second) }
        // A trial v1 image whose key is lost, and a corrupt image.
        val third = namespace()
        vault.commit(third, "0", slots(third), JSONObject.NULL)
        assertTrue(prefs().edit().putString(third, sealV1(third, UUID.randomUUID().toString().replace("-", ""))).commit())
        keys().deleteEntry(NativeVault.alias(third))
        vault.destroy(third, null); expectFailure("Destroyed") { vault.load(third) }
        val fourth = namespace()
        vault.commit(fourth, "0", slots(fourth), JSONObject.NULL)
        assertTrue(prefs().edit().putString(fourth, "v2.garbage").commit())
        expectFailure("Corrupt") { vault.load(fourth) }
        expectFailure("Busy") { vault.destroy(fourth, "0") }
        vault.destroy(fourth, null)
        assertFalse(keys().containsAlias(NativeVault.alias(fourth))); expectFailure("Destroyed") { vault.load(fourth) }
        // Nothing stored: only revision 0 consumes the id.
        val fifth = namespace()
        expectFailure("Busy") { vault.destroy(fifth, null) }
        vault.destroy(fifth, "0"); expectFailure("Destroyed") { vault.load(fifth) }
    }
    @Test fun rejectsForeignSlotsBeforeCreatingAnAlias() {
        val namespace = namespace(); val vault = NativeVault(context)
        expectFailure("InvalidInput") { vault.commit(namespace, "0", slots("fathom-other"), JSONObject.NULL) }
        assertFalse(keys().containsAlias(NativeVault.alias(namespace))); assertFalse(prefs().contains(namespace))
    }
    @Test fun destroysTheWrappingKeyAndPermanentlyConsumesTheNamespace() {
        val namespace = namespace(); val vault = NativeVault(context)
        val revision = vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        vault.destroy(namespace, revision)
        assertFalse(keys().containsAlias(NativeVault.alias(namespace))); assertFalse(prefs().contains(namespace))
        expectFailure("Destroyed") { NativeVault(context).load(namespace) }
        expectFailure("Destroyed") { vault.commit(namespace, "0", slots(namespace), JSONObject.NULL) }
        assertFalse(keys().containsAlias(NativeVault.alias(namespace)))
    }
    @Test fun aTombstoneWithARemainingKeyFinishesTheDeletionAndThenSaysDestroyed() {
        val namespace = namespace(); val vault = NativeVault(context)
        vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        // A process that died after the tombstone and before the key went.
        assertTrue(prefs().edit().remove(namespace).putBoolean("destroyed:$namespace", true).commit())
        assertTrue(keys().containsAlias(NativeVault.alias(namespace)))
        expectFailure("Destroyed") { NativeVault(context).load(namespace) }
        assertFalse(keys().containsAlias(NativeVault.alias(namespace)))
        expectFailure("Destroyed") { vault.commit(namespace, "0", slots(namespace), JSONObject.NULL) }
        expectFailure("Destroyed") { vault.destroy(namespace, null) }
        prefs().edit().remove("destroyed:$namespace").commit()
    }
    @Test fun aTombstoneBesideAnImageStaysUncertain() {
        val namespace = namespace(); val vault = NativeVault(context)
        vault.commit(namespace, "0", slots(namespace), JSONObject.NULL)
        assertTrue(prefs().edit().putBoolean("destroyed:$namespace", true).commit())
        expectFailure("StorageUncertain") { NativeVault(context).load(namespace) }
        keys().deleteEntry(NativeVault.alias(namespace))
        prefs().edit().remove(namespace).remove("destroyed:$namespace").commit()
    }
    @Test fun keepsTheDeviceSetupStampAndRefusesOtherSlots() {
        val namespace = namespace(); val vault = NativeVault(context)
        val image = JSONObject().put("$namespace.method", "grace").put("$namespace.deviceSetupIncarnation", "v1")
        val first = vault.commit(namespace, "0", image, JSONObject.NULL)
        assertEquals("v1", NativeVault(context).load(namespace).getJSONObject("slots").getString("$namespace.deviceSetupIncarnation"))
        // A removal keeps the stamp alone, as the browser keeps it in localStorage.
        val second = vault.commit(namespace, first, JSONObject().put("$namespace.deviceSetupIncarnation", "removing-v1"), JSONObject.NULL)
        assertEquals("removing-v1", vault.load(namespace).getJSONObject("slots").getString("$namespace.deviceSetupIncarnation"))
        expectFailure("InvalidInput") { vault.commit(namespace, second, JSONObject().put("$namespace.deviceSetupOther", "v1"), JSONObject.NULL) }
        vault.destroy(namespace, second)
    }
}
