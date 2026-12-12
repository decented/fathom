package org.fathom.trial

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.annotation.RequiresApi
import java.security.KeyStore
import java.util.concurrent.Executor
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** The platform's half: the second Keystore key and the system prompt. The rules it follows are in BiometricEngine.kt and tested there; this file is run only on a phone. */
internal class AndroidBiometricPlatform(
    private val context: Context,
    private val activity: () -> Activity?,
    private val callbacks: Executor,
    private val onMain: (() -> Unit) -> Unit,
) : BiometricPlatform {
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    override fun availability(): BiometricAvailability {
        val sdk = Build.VERSION.SDK_INT
        return when {
            sdk < 28 -> biometricAvailabilityFrom(sdk, null, false)
            sdk == 28 -> biometricAvailabilityFrom(sdk, null, hasBiometricFeature())
            sdk == 29 -> biometricAvailabilityFrom(sdk, askManager29(), false)
            else -> biometricAvailabilityFrom(sdk, askManager30(), false)
        }
    }
    private fun hasBiometricFeature(): Boolean = context.packageManager.run { hasSystemFeature(PackageManager.FEATURE_FINGERPRINT) || hasSystemFeature(PackageManager.FEATURE_FACE) || hasSystemFeature(PackageManager.FEATURE_IRIS) }
    @RequiresApi(29) @Suppress("DEPRECATION")
    private fun askManager29(): Int = context.getSystemService(BiometricManager::class.java).canAuthenticate()
    @RequiresApi(30)
    private fun askManager30(): Int = context.getSystemService(BiometricManager::class.java).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)

    override fun generateKey(alias: String) {
        val builder = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true)
        when (biometricKeyRule(Build.VERSION.SDK_INT)) {
            BiometricKeyRule.PARAMETERS -> parameters(builder)
            BiometricKeyRule.VALIDITY_MINUS_ONE -> validity(builder)
        }
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(builder.build()) }.generateKey()
    }
    @RequiresApi(30)
    private fun parameters(builder: KeyGenParameterSpec.Builder) { builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG) }
    @Suppress("DEPRECATION")
    private fun validity(builder: KeyGenParameterSpec.Builder) { builder.setUserAuthenticationValidityDurationSeconds(-1) }

    /** Gone is dead: some versions delete such a key with the screen lock. */
    private fun key(alias: String): SecretKey = keys.getKey(alias, null) as? SecretKey ?: throw BiometricFailure(BIOMETRIC_INVALIDATED)
    override fun encryptCipher(alias: String): Cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key(alias)) }
    override fun decryptCipher(alias: String, iv: ByteArray): Cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(alias), GCMParameterSpec(128, iv)) }
    override fun aliases(): List<String> = keys.aliases().toList()
    override fun deleteKey(alias: String) { if (keys.containsAlias(alias)) keys.deleteEntry(alias) }

    override fun prompt(cipher: Cipher, words: BiometricWords, answer: BiometricAnswer): () -> Unit {
        val signal = CancellationSignal()
        onMain {
            val host = activity()
            when {
                Build.VERSION.SDK_INT < 28 || host == null -> callbacks.execute { answer.ended(BIOMETRIC_UNAVAILABLE) }
                !signal.isCanceled -> try { show(host, cipher, words, answer, signal) }
                    catch (_: Exception) { callbacks.execute { answer.ended(BIOMETRIC_FAILED) } }
            }
        }
        return { signal.cancel() }
    }
    @RequiresApi(28)
    private fun show(host: Activity, cipher: Cipher, words: BiometricWords, answer: BiometricAnswer, signal: CancellationSignal) {
        val builder = BiometricPrompt.Builder(host)
            .setTitle(words.title)
            // The system's own button: Fathom's PIN is the way back, never the phone's credential.
            .setNegativeButton(words.cancel, callbacks) { _, _ -> answer.ended(BIOMETRIC_CANCELLED) }
        if (biometricPromptNamesAuthenticators(Build.VERSION.SDK_INT)) strong(builder)
        builder.build().authenticate(BiometricPrompt.CryptoObject(cipher), signal, callbacks, object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) { answer.succeeded(result.cryptoObject?.cipher ?: cipher) }
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence?) { answer.ended(biometricPromptFailure(errorCode)) }
            // A finger not recognised: the prompt says so itself and stays up.
        })
    }
    @RequiresApi(30)
    private fun strong(builder: BiometricPrompt.Builder) { builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG) }
}
