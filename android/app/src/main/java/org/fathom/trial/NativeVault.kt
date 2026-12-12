package org.fathom.trial

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class VaultFailure(val code: String) : Exception("Native wrapping operation could not complete")

/** One authenticated encrypted snapshot per namespace. No raw Android key is
 * returned to the app process or bridge. SharedPreferences.commit, rather than
 * apply, is the publication boundary; uncertainty forbids further mutation. */
internal class NativeVault(context: Context) {
    private val preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    companion object {
        internal const val PREFERENCES = "fathom-native-vault-v1"
        private val monitor = Any()
        private val poisoned = mutableSetOf<String>()
        private val namespacePattern = Regex("fathom-[A-Za-z0-9_-]{1,64}")
        private val revisionPattern = Regex("[a-f0-9]{32}")
        // keystore-kit's six slots, plus the strict device set-up stamp (spec 02 §3), which a burn keeps.
        private val suffixes = setOf("method", "pin.encryptedKey", "biometric.credentialId", "biometric.encryptedKey", "credentialId", "encryptedKey", "deviceSetupIncarnation")
        internal fun alias(namespace: String) = "fathom-native-vault-v1:$namespace"
    }

    private fun admit(namespace: String) {
        if (!namespacePattern.matches(namespace)) throw VaultFailure("InvalidInput")
        if (poisoned.contains(namespace)) throw VaultFailure("StorageUncertain")
        if (preferences.getBoolean("destroyed:$namespace", false)) {
            // A durable tombstone precedes deletion of the non-exportable key. A later
            // process finishes an interrupted deletion here, and says Destroyed only once
            // ciphertext and key are gone: ordinary removal callers trust Destroyed.
            if (preferences.contains(namespace)) throw VaultFailure("StorageUncertain")
            removeAlias(namespace)
            throw VaultFailure("Destroyed")
        }
    }

    private fun removeAlias(namespace: String) {
        try {
            // The profile's biometric keys go with the vault key (docs/m5-android-biometrics.md): a copy never outlives its image, and a kill here is finished by `admit`.
            val names = biometricAliases(keys.aliases().toList(), namespace) + alias(namespace)
            for (name in names) if (keys.containsAlias(name)) keys.deleteEntry(name)
            for (name in names) if (keys.containsAlias(name)) throw VaultFailure("StorageUncertain")
        } catch (_: Exception) { poisoned.add(namespace); throw VaultFailure("StorageUncertain") }
    }

    private fun key(namespace: String, create: Boolean): SecretKey {
        val alias = alias(namespace)
        val existing = try { keys.getKey(alias, null) } catch (error: Exception) { throw vaultKeyReadFailure(error) }
        if (existing != null) return existing as? SecretKey ?: throw VaultFailure("Corrupt")
        if (!create) throw VaultFailure("KeyLost")
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build())
        }.generateKey()
    }

    // v1 (the 4a trial images) bound only the namespace and kept the revision inside
    // the ciphertext. v2 also writes the revision in a cleartext header and binds it
    // by the AAD, so a destroy can compare it without the key. Read both; write v2.
    private fun aadV1(namespace: String) = "fathom-native-vault-v1|$namespace|snapshot".toByteArray(Charsets.UTF_8)
    private fun aadV2(namespace: String, revision: String) = "fathom-native-vault-v2|$namespace|$revision".toByteArray(Charsets.UTF_8)

    private fun seal(namespace: String, revision: String, image: JSONObject): String {
        if (!revisionPattern.matches(revision) || image.getString("revision") != revision) throw VaultFailure("InvalidInput")
        val plaintext = image.toString().toByteArray(Charsets.UTF_8)
        try {
            if (plaintext.size > 65536) throw VaultFailure("InvalidInput")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key(namespace, true))
            cipher.updateAAD(aadV2(namespace, revision))
            val encrypted = cipher.doFinal(plaintext)
            if (cipher.iv.size != 12) throw VaultFailure("Corrupt")
            return "v2.$revision." + Base64.encodeToString(cipher.iv + encrypted, Base64.NO_WRAP)
        } finally { plaintext.fill(0) }
    }

    /** The cleartext revision of a v2 image, without the key; null for a v1 image.
     * A v2 image whose header cannot be read is Corrupt. */
    internal fun header(encoded: String): String? {
        if (encoded.startsWith("v1.")) return null
        if (!encoded.startsWith("v2.") || encoded.length < 36 || encoded[35] != '.') throw VaultFailure("Corrupt")
        val revision = encoded.substring(3, 35)
        if (!revisionPattern.matches(revision)) throw VaultFailure("Corrupt")
        return revision
    }

    private fun open(namespace: String, encoded: String): JSONObject {
        if (encoded.length > 90000) throw VaultFailure("Corrupt")
        val revision = header(encoded)
        val body = if (revision == null) encoded.substring(3) else encoded.substring(36)
        val encryptionKey = key(namespace, false)
        try {
            val bytes = Base64.decode(body, Base64.NO_WRAP)
            if (bytes.size < 28) throw VaultFailure("Corrupt")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, encryptionKey, GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
            cipher.updateAAD(if (revision == null) aadV1(namespace) else aadV2(namespace, revision))
            val plaintext = cipher.doFinal(bytes, 12, bytes.size - 12)
            try {
                val result = JSONObject(plaintext.toString(Charsets.UTF_8))
                validate(namespace, result.getJSONObject("slots"), result.get("grace"))
                val inner = result.getString("revision")
                if (!revisionPattern.matches(inner) || revision != null && inner != revision) throw VaultFailure("Corrupt")
                return result
            } finally { plaintext.fill(0) }
        } catch (error: Exception) { throw vaultOpenFailure(error) }
    }

    private fun validate(namespace: String, slots: JSONObject, grace: Any) {
        if (slots.length() > suffixes.size) throw VaultFailure("InvalidInput")
        for (name in slots.keys()) {
            if (!name.startsWith("$namespace.") || !suffixes.contains(name.substring(namespace.length + 1))) throw VaultFailure("InvalidInput")
            val value = slots.get(name)
            if (value !is String || value.length > 8192) throw VaultFailure("InvalidInput")
        }
        if (grace !== JSONObject.NULL) {
            if (grace !is JSONObject || grace.length() != 2 || !revisionPattern.matches(grace.getString("id")) || !Regex("[A-Za-z0-9+/]{123}=").matches(grace.getString("wrapped"))) throw VaultFailure("InvalidInput")
        }
    }

    private fun read(namespace: String): JSONObject {
        val encoded = preferences.getString(namespace, null)
        return if (encoded == null) JSONObject().put("revision", "0").put("slots", JSONObject()).put("grace", JSONObject.NULL)
        else open(namespace, encoded)
    }

    /** Work that must not pass a destroy: a biometric key made after this returned has been or will be swept with its namespace's others. */
    fun admitted(namespace: String, work: () -> Unit) = synchronized(monitor) {
        admit(namespace)
        work()
    }

    fun load(namespace: String): JSONObject = synchronized(monitor) {
        admit(namespace)
        read(namespace)
    }

    fun commit(namespace: String, revision: String, slots: JSONObject, grace: Any): String = synchronized(monitor) {
        admit(namespace)
        validate(namespace, slots, grace)
        if (read(namespace).getString("revision") != revision) throw VaultFailure("Busy")
        val next = UUID.randomUUID().toString().replace("-", "")
        val encoded = seal(namespace, next, JSONObject().put("revision", next).put("slots", slots).put("grace", grace))
        if (!preferences.edit().putString(namespace, encoded).commit()) {
            poisoned.add(namespace)
            throw VaultFailure("StorageUncertain")
        }
        next
    }

    /** `revision` is the revision the page holds ("0" for no image), compared with the
     * v2 header without the key (a v1 image is opened to compare). Null means the page
     * found the image unopenable (KeyLost or Corrupt): it is destroyed only if it still
     * will not open, so a key-lost profile can be removed (the forgotten-lock re-key). */
    fun destroy(namespace: String, revision: String?) = synchronized(monitor) {
        admit(namespace)
        if (revision != null && !(revision == "0" || revisionPattern.matches(revision))) throw VaultFailure("InvalidInput")
        val encoded = preferences.getString(namespace, null)
        val matches = when {
            encoded == null -> revision == "0"
            revision == null -> try { open(namespace, encoded); false } catch (error: VaultFailure) { error.code == "KeyLost" || error.code == "Corrupt" }
            else -> {
                val stored = try { header(encoded) } catch (_: VaultFailure) { throw VaultFailure("Busy") }
                (stored ?: open(namespace, encoded).getString("revision")) == revision
            }
        }
        if (!matches) throw VaultFailure("Busy")
        if (!preferences.edit().remove(namespace).putBoolean("destroyed:$namespace", true).commit()) {
            poisoned.add(namespace)
            throw VaultFailure("StorageUncertain")
        }
        removeAlias(namespace)
    }
}

/** What a failure to open an image means. Corrupt lets a destroy go ahead without the revision, so only a failure that says
 * the bytes themselves are bad reports it; a Keystore that fails for now (a provider or transient failure) is NativeFailure, and destroys nothing. */
internal fun vaultOpenFailure(error: Exception): VaultFailure = when (error) {
    is VaultFailure -> error
    is javax.crypto.AEADBadTagException, is IllegalArgumentException, is org.json.JSONException -> VaultFailure("Corrupt")
    else -> VaultFailure("NativeFailure")
}

/** What a failure to read the Keystore key means. KeyLost is destroy authority, so a failure that may pass must never read as it. The Android Keystore
 * provider turns every keystore error (a daemon or system error among them) into an UnrecoverableKeyException carrying that error as its cause, so only one
 * with no cause says the key itself is unusable. A key that is really gone reads as null from getKey (KeyLost, above). A key unusable for good but reported
 * only through the generic path stays NativeFailure: its re-key stops there rather than risk a good image. */
internal fun vaultKeyReadFailure(error: Exception): VaultFailure = when {
    error is java.security.UnrecoverableKeyException && error.cause == null -> VaultFailure("KeyLost")
    else -> VaultFailure("NativeFailure")
}
