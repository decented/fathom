package org.fathom.trial

import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.security.keystore.KeyPermanentlyInvalidatedException
import java.security.InvalidAlgorithmParameterException
import java.security.UnrecoverableKeyException
import java.util.Base64
import java.util.UUID
import javax.crypto.Cipher

/** Never `KeyLost` or `Corrupt`, which carry the authority to destroy a profile: a biometric failure speaks only for the biometric key. */
internal class BiometricFailure(val code: String) : Exception("Biometric operation could not complete")

internal const val BIOMETRIC_CANCELLED = "BiometricCancelled"
internal const val BIOMETRIC_LOCKOUT = "BiometricLockout"
internal const val BIOMETRIC_INVALIDATED = "BiometricInvalidated"
internal const val BIOMETRIC_NONE_ENROLLED = "BiometricNoneEnrolled"
internal const val BIOMETRIC_NO_HARDWARE = "BiometricNoHardware"
internal const val BIOMETRIC_UNAVAILABLE = "BiometricUnavailable"
internal const val BIOMETRIC_BUSY = "BiometricBusy"
internal const val BIOMETRIC_FAILED = "BiometricFailed"

/** UNKNOWN: Android 9 has no way to ask without trying. A key generated or a prompt shown then says. */
internal enum class BiometricAvailability { READY, NONE_ENROLLED, NO_HARDWARE, UNAVAILABLE, UNKNOWN }

/** Android 9 brought the system prompt; 10 the manager; 11 asking for strong biometrics by name. Below 9 there's no system prompt, and the PIN stays the only way. */
internal fun biometricAvailabilityFrom(sdk: Int, managerCode: Int?, hasFeature: Boolean): BiometricAvailability = when {
    sdk < 28 -> BiometricAvailability.NO_HARDWARE
    sdk == 28 -> if (hasFeature) BiometricAvailability.UNKNOWN else BiometricAvailability.NO_HARDWARE
    else -> when (managerCode) {
        BiometricManager.BIOMETRIC_SUCCESS -> BiometricAvailability.READY
        BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> BiometricAvailability.NONE_ENROLLED
        BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE -> BiometricAvailability.NO_HARDWARE
        else -> BiometricAvailability.UNAVAILABLE
    }
}

/** How a key is told to want a strong biometric for every use. From Android 11 by name; below it a validity of -1 says the same, and only a biometric can authorise such a key. */
internal enum class BiometricKeyRule { PARAMETERS, VALIDITY_MINUS_ONE }
internal fun biometricKeyRule(sdk: Int) = if (sdk >= 30) BiometricKeyRule.PARAMETERS else BiometricKeyRule.VALIDITY_MINUS_ONE
/** `setAllowedAuthenticators` is Android 11's; below it a prompt with a crypto object can only be answered by a biometric that can authorise the key, and one that can't ends in a failed cipher. */
internal fun biometricPromptNamesAuthenticators(sdk: Int) = sdk >= 30

internal fun biometricPromptFailure(code: Int): String = when (code) {
    BiometricPrompt.BIOMETRIC_ERROR_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_USER_CANCELED, BiometricPrompt.BIOMETRIC_ERROR_TIMEOUT -> BIOMETRIC_CANCELLED
    BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT, BiometricPrompt.BIOMETRIC_ERROR_LOCKOUT_PERMANENT -> BIOMETRIC_LOCKOUT
    BiometricPrompt.BIOMETRIC_ERROR_NO_BIOMETRICS -> BIOMETRIC_NONE_ENROLLED
    BiometricPrompt.BIOMETRIC_ERROR_HW_NOT_PRESENT -> BIOMETRIC_NO_HARDWARE
    BiometricPrompt.BIOMETRIC_ERROR_HW_UNAVAILABLE -> BIOMETRIC_UNAVAILABLE
    else -> BIOMETRIC_FAILED
}

/** What a failure using the key means. A key can say it's dead at `Cipher.init`, at `doFinal` as a cause, or, on the versions that delete it with the screen lock, by being gone. As for
 * the vault key, the provider wraps a keystore error that may pass in an UnrecoverableKeyException with that error as its cause, so only one with no cause says the key itself is unusable. */
internal fun biometricKeyFailure(error: Throwable): BiometricFailure {
    if (error is BiometricFailure) return error
    var at: Throwable? = error
    var depth = 0
    while (at != null && depth++ < 8) { if (at is KeyPermanentlyInvalidatedException) return BiometricFailure(BIOMETRIC_INVALIDATED); at = at.cause }
    return if (error is UnrecoverableKeyException && error.cause == null) BiometricFailure(BIOMETRIC_INVALIDATED) else BiometricFailure(BIOMETRIC_FAILED)
}
/** A key wanting a biometric can't be made with none enrolled or no screen lock: the platform refuses at `init` or at `generateKey`. */
internal fun biometricGenerateFailure(error: Throwable): BiometricFailure = when (error) {
    is BiometricFailure -> error
    is InvalidAlgorithmParameterException, is IllegalStateException -> BiometricFailure(BIOMETRIC_NONE_ENROLLED)
    else -> BiometricFailure(BIOMETRIC_FAILED)
}

internal class BiometricWords(val title: String, val cancel: String)
internal interface BiometricAnswer { fun succeeded(cipher: Cipher); fun ended(code: String) }
/** The Android half. Every use of a key, and the prompt. */
internal interface BiometricPlatform {
    fun availability(): BiometricAvailability
    /** Throws `BiometricFailure`. */
    fun generateKey(alias: String)
    fun encryptCipher(alias: String): Cipher
    fun decryptCipher(alias: String, iv: ByteArray): Cipher
    fun aliases(): List<String>
    fun deleteKey(alias: String)
    /** Shows the prompt. What it returns ends it, and may be called before the prompt has shown. */
    fun prompt(cipher: Cipher, words: BiometricWords, answer: BiometricAnswer): () -> Unit
}

private const val ALIAS_PREFIX = "fathom-biometric-v1:"
internal fun biometricAlias(namespace: String, id: String) = "$ALIAS_PREFIX$namespace:$id"
/** The names of a namespace's biometric keys. The colon ends the namespace, so `fathom-a` never takes `fathom-a-b`'s. */
internal fun biometricAliases(all: Iterable<String>, namespace: String): List<String> = all.filter { it.startsWith("$ALIAS_PREFIX$namespace:") }
private val namespacePattern = Regex("fathom-[A-Za-z0-9_-]{1,64}")
private val idPattern = Regex("[a-f0-9]{32}")
private val copyPattern = Regex("[A-Za-z0-9+/]{80}")
private const val PROFILE_KEY_SIZE = 32
private const val COPY_SIZE = 12 + PROFILE_KEY_SIZE + 16

/** The profile key crossing the bridge: lowercase hex, for one call and only after a finger, the plain form the PIN paths hold it in. Capacitor's logging is `none`. A string can't be zeroed; the byte buffers either side of it are. */
internal interface BiometricKeyCodec {
    /** The bytes are the caller's to zero. */
    fun open(keyHex: String): ByteArray
    fun text(plain: ByteArray): String
}
internal object HexBiometricKeyCodec : BiometricKeyCodec {
    private val pattern = Regex("[0-9a-f]{${PROFILE_KEY_SIZE * 2}}")
    override fun open(keyHex: String): ByteArray {
        if (!pattern.matches(keyHex)) throw BiometricFailure(BIOMETRIC_FAILED)
        return ByteArray(PROFILE_KEY_SIZE) { keyHex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }
    override fun text(plain: ByteArray): String {
        val digits = CharArray(plain.size * 2)
        for (index in plain.indices) { val byte = plain[index].toInt() and 0xff; digits[index * 2] = "0123456789abcdef"[byte ushr 4]; digits[index * 2 + 1] = "0123456789abcdef"[byte and 15] }
        return String(digits).also { digits.fill('0') }
    }
}

/** One prompt at a time, in the whole app. No key is held anywhere but in the Keystore, and nothing here reaches disk: a process killed at any step leaves at most a key no image names, for
 * the next enrolment or the profile's removal to sweep. `admitted` runs under the vault's lock and refuses a destroyed namespace, so a key can't be made after its profile's removal has swept. */
internal class BiometricEngine(
    private val platform: BiometricPlatform,
    private val admitted: (String, () -> Unit) -> Unit,
    private val codec: BiometricKeyCodec = HexBiometricKeyCodec,
    private val newId: () -> String = { UUID.randomUUID().toString().replace("-", "") },
) {
    private enum class Phase { STARTING, PROMPT, WAITING, DONE }
    private class Flight(val namespace: String, val alias: String?, val end: (String) -> Unit) {
        var phase = Phase.STARTING
        var endPrompt: (() -> Unit)? = null
        var cipher: Cipher? = null
        var id: String? = null
    }
    private val lock = Any()
    private var flight: Flight? = null

    private fun checkNamespace(namespace: String) { if (!namespacePattern.matches(namespace)) throw BiometricFailure(BIOMETRIC_FAILED) }
    private fun checkId(id: String) { if (!idPattern.matches(id)) throw BiometricFailure(BIOMETRIC_FAILED) }

    /** An enrolment that has had its finger and was never finished (a page reloaded under it) holds nothing up. A prompt on the screen does. */
    private fun claim(namespace: String, alias: String?, end: (String) -> Unit): Flight {
        var abandoned: Flight? = null
        val mine = synchronized(lock) {
            val current = flight
            if (current != null) {
                if (current.phase != Phase.WAITING) throw BiometricFailure(BIOMETRIC_BUSY)
                current.phase = Phase.DONE
                abandoned = current
            }
            Flight(namespace, alias, end).also { flight = it }
        }
        abandoned?.alias?.let(::dropKey)
        return mine
    }
    private fun dropKey(alias: String) { try { platform.deleteKey(alias) } catch (_: Exception) { /* A key no image names opens nothing, and is swept later. */ } }
    /** Once only: a late answer from a prompt already ended finds nothing here. */
    private fun leave(from: Flight, next: Phase): Boolean = synchronized(lock) {
        if (from.phase != Phase.PROMPT && from.phase != Phase.STARTING) return false
        from.phase = next
        if (next == Phase.DONE && flight === from) flight = null
        true
    }
    private fun start(mine: Flight, cipher: Cipher, words: BiometricWords, finger: (Cipher) -> Unit) {
        synchronized(lock) { if (mine.phase != Phase.STARTING) return; mine.phase = Phase.PROMPT }
        val end = platform.prompt(cipher, words, object : BiometricAnswer {
            override fun succeeded(cipher: Cipher) { finger(cipher) }
            override fun ended(code: String) { if (leave(mine, Phase.DONE)) mine.end(code) }
        })
        val over = synchronized(lock) { if (mine.phase == Phase.PROMPT) { mine.endPrompt = end; false } else true }
        if (over) end()
    }

    /** `credentialId` null: only whether it can be offered. A copy's key is looked at first, since a dead one is the more useful thing to know. */
    fun status(namespace: String, credentialId: String?): String {
        checkNamespace(namespace)
        if (credentialId != null) {
            checkId(credentialId)
            try { platform.encryptCipher(biometricAlias(namespace, credentialId)) }
            catch (error: Exception) { if (biometricKeyFailure(error).code == BIOMETRIC_INVALIDATED) return "invalidated" }
        }
        return when (platform.availability()) {
            BiometricAvailability.READY, BiometricAvailability.UNKNOWN -> "ready"
            BiometricAvailability.NONE_ENROLLED -> "none-enrolled"
            BiometricAvailability.NO_HARDWARE -> "no-hardware"
            BiometricAvailability.UNAVAILABLE -> "unavailable"
        }
    }

    /** A new key each time, so the copy already in the image and its key stay whole until the commit that replaces them. */
    fun enrolBegin(namespace: String, words: BiometricWords, done: (Result<Unit>) -> Unit) {
        try {
            checkNamespace(namespace)
            val id = newId()
            checkId(id)
            val alias = biometricAlias(namespace, id)
            val mine = claim(namespace, alias) { code -> dropKey(alias); done(Result.failure(BiometricFailure(code))) }
            val cipher = try {
                admitted(namespace) { try { platform.generateKey(alias) } catch (error: Exception) { throw if (error is VaultFailure) error else biometricGenerateFailure(error) } }
                platform.encryptCipher(alias)
            } catch (error: Exception) {
                if (leave(mine, Phase.DONE)) { dropKey(alias); done(Result.failure(if (error is VaultFailure) error else biometricKeyFailure(error))) }
                return
            }
            start(mine, cipher, words) { authorised ->
                // The finger is given. The cipher waits for the key, which isn't out of the page until now.
                mine.cipher = authorised; mine.id = id
                if (leave(mine, Phase.WAITING)) done(Result.success(Unit))
            }
        } catch (error: Exception) { done(Result.failure(error)) }
    }

    /** Returns `credentialId`, then the copy. */
    fun enrolFinish(namespace: String, keyHex: String): Pair<String, String> {
        val mine = synchronized(lock) {
            val current = flight
            if (current == null || current.namespace != namespace || current.phase != Phase.WAITING) throw BiometricFailure(BIOMETRIC_FAILED)
            current.phase = Phase.DONE
            flight = null
            current
        }
        val alias = mine.alias!!
        try {
            val id = mine.id!!
            val plain = codec.open(keyHex)
            try {
                if (plain.size != PROFILE_KEY_SIZE) throw BiometricFailure(BIOMETRIC_FAILED)
                val cipher = mine.cipher!!
                cipher.updateAAD(biometricCopyAad(namespace, id))
                val encrypted = cipher.doFinal(plain)
                val combined = cipher.iv + encrypted
                if (combined.size != COPY_SIZE) throw BiometricFailure(BIOMETRIC_FAILED)
                return Pair(id, Base64.getEncoder().encodeToString(combined))
            } finally { plain.fill(0) }
        } catch (error: Exception) {
            dropKey(alias)
            throw biometricKeyFailure(error)
        }
    }

    fun unwrap(namespace: String, credentialId: String, encryptedKey: String, words: BiometricWords, done: (Result<String>) -> Unit) {
        try {
            checkNamespace(namespace)
            checkId(credentialId)
            if (!copyPattern.matches(encryptedKey)) throw BiometricFailure(BIOMETRIC_FAILED)
            val copy = Base64.getDecoder().decode(encryptedKey)
            val mine = claim(namespace, null) { code -> done(Result.failure(BiometricFailure(code))) }
            // The key says it's dead here, before any prompt: no one is asked for a finger that can't help.
            val cipher = try { platform.decryptCipher(biometricAlias(namespace, credentialId), copy.copyOfRange(0, 12)) }
            catch (error: Exception) { if (leave(mine, Phase.DONE)) done(Result.failure(biometricKeyFailure(error))); return }
            start(mine, cipher, words) { authorised ->
                if (leave(mine, Phase.DONE)) {
                    val answer = try {
                        authorised.updateAAD(biometricCopyAad(namespace, credentialId))
                        val plain = authorised.doFinal(copy, 12, copy.size - 12)
                        try {
                            if (plain.size != PROFILE_KEY_SIZE) throw BiometricFailure(BIOMETRIC_FAILED)
                            Result.success(codec.text(plain))
                        } finally { plain.fill(0) }
                    } catch (error: Exception) { Result.failure(biometricKeyFailure(error)) }
                    done(answer)
                }
            }
        } catch (error: Exception) { done(Result.failure(error)) }
    }

    /** Ends this namespace's prompt, or the enrolment waiting after one, at once: a late answer from the platform finds nothing. */
    fun cancel(namespace: String) { checkNamespace(namespace); end { it.namespace == namespace } }
    /** The activity went away. A system prompt has nothing to answer to. */
    fun cancelAny() { end { true } }
    private fun end(which: (Flight) -> Boolean) {
        var waiting = false
        val mine = synchronized(lock) {
            val current = flight
            if (current == null || !which(current) || current.phase == Phase.DONE) return
            waiting = current.phase == Phase.WAITING
            current.phase = Phase.DONE
            flight = null
            current
        }
        mine.endPrompt?.invoke()
        if (waiting) mine.alias?.let(::dropKey) else mine.end(BIOMETRIC_CANCELLED)
    }

    /** All this namespace's keys but `keep`, and but an enrolment's under way: its commit decides for itself. */
    fun forget(namespace: String, keep: String?) {
        checkNamespace(namespace)
        if (keep != null) checkId(keep)
        val spared = synchronized(lock) { flight?.alias }
        val kept = keep?.let { biometricAlias(namespace, it) }
        try { for (alias in biometricAliases(platform.aliases(), namespace)) if (alias != kept && alias != spared) platform.deleteKey(alias) }
        catch (_: Exception) { throw BiometricFailure(BIOMETRIC_FAILED) }
    }
}

internal fun biometricCopyAad(namespace: String, id: String) = "fathom-biometric-v1|$namespace|$id".toByteArray(Charsets.UTF_8)
