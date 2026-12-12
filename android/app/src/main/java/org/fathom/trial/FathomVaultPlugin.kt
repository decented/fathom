package org.fathom.trial

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.util.concurrent.Executors

@CapacitorPlugin(name = "FathomVault")
class FathomVaultPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()
    private val vault by lazy { NativeVault(context) }
    private val biometric by lazy {
        BiometricEngine(AndroidBiometricPlatform(context, { activity }, executor) { work -> bridge.executeOnMainThread(work) }, { namespace, work -> vault.admitted(namespace, work) })
    }

    private fun refuse(call: PluginCall, error: Throwable) = when (error) {
        is VaultFailure -> call.reject("Native wrapping operation could not complete", error.code)
        is BiometricFailure -> call.reject("Native wrapping operation could not complete", error.code)
        else -> call.reject("Native wrapping operation could not complete", "NativeFailure")
    }
    private fun admitted(call: PluginCall, work: () -> Unit) {
        // Capacitor admits only the trusted main-frame origin; also refuse a
        // plugin call after navigation away from the bundled origin.
        bridge.executeOnMainThread {
            if (bridge.webView.url?.startsWith("https://localhost/") != true || executor.isShutdown) {
                call.reject("Native wrapping unavailable", "NotSupported")
            } else executor.execute(work)
        }
    }
    private fun perform(call: PluginCall, work: () -> JSObject) = admitted(call) {
        try { call.resolve(work()) } catch (error: Exception) { refuse(call, error) }
    }
    /** A call a prompt answers later. The executor runs it and the answer. Its options hold nothing but sealed bytes, and no activity result is started, so Capacitor saves none of them. */
    private fun performLater(call: PluginCall, work: (done: (Result<JSObject>) -> Unit) -> Unit) = admitted(call) {
        try { work { answer -> answer.fold({ call.resolve(it) }, { refuse(call, it) }) } } catch (error: Exception) { refuse(call, error) }
    }
    private fun namespace(call: PluginCall): String = call.getString("namespace") ?: throw VaultFailure("InvalidInput")
    private fun text(call: PluginCall, name: String): String = call.getString(name) ?: throw BiometricFailure(BIOMETRIC_FAILED)
    private fun words(call: PluginCall) = BiometricWords(text(call, "title").take(120), text(call, "cancel").take(60))
    @PluginMethod fun load(call: PluginCall) = perform(call) { JSObject.fromJSONObject(vault.load(namespace(call))) }
    @PluginMethod fun commit(call: PluginCall) = perform(call) {
        val slots = call.data.get("slots") as? JSONObject ?: throw VaultFailure("InvalidInput")
        val revision = call.getString("revision") ?: throw VaultFailure("InvalidInput")
        JSObject().put("revision", vault.commit(namespace(call), revision, slots, call.data.get("grace")))
    }
    @PluginMethod fun destroy(call: PluginCall) = perform(call) {
        // An explicit null is the page's "found unopenable"; a missing field is refused.
        if (!call.data.has("revision")) throw VaultFailure("InvalidInput")
        val revision = if (call.data.isNull("revision")) null else call.data.get("revision") as? String ?: throw VaultFailure("InvalidInput")
        vault.destroy(namespace(call), revision)
        JSObject()
    }
    @PluginMethod fun biometricStatus(call: PluginCall) = perform(call) { JSObject().put("status", biometric.status(namespace(call), if (call.data.isNull("credentialId")) null else text(call, "credentialId"))) }
    @PluginMethod fun biometricEnrolBegin(call: PluginCall) = performLater(call) { done ->
        biometric.enrolBegin(namespace(call), words(call)) { answer -> done(answer.map { JSObject() }) }
    }
    @PluginMethod fun biometricEnrolFinish(call: PluginCall) = perform(call) {
        val (credentialId, encryptedKey) = biometric.enrolFinish(namespace(call), text(call, "keyHex"))
        JSObject().put("credentialId", credentialId).put("encryptedKey", encryptedKey)
    }
    @PluginMethod fun biometricUnwrap(call: PluginCall) = performLater(call) { done ->
        biometric.unwrap(namespace(call), text(call, "credentialId"), text(call, "encryptedKey"), words(call)) { answer ->
            done(answer.map { keyHex -> JSObject().put("keyHex", keyHex) })
        }
    }
    @PluginMethod fun biometricCancel(call: PluginCall) = perform(call) { biometric.cancel(namespace(call)); JSObject() }
    @PluginMethod fun biometricForget(call: PluginCall) = perform(call) { biometric.forget(namespace(call), if (call.data.isNull("keep")) null else text(call, "keep")); JSObject() }
    // The system prompt has nothing to answer to once the app is off the screen. A prompt ended here tells the page it was cancelled, and the PIN is there as ever.
    override fun handleOnStop() { if (!executor.isShutdown) executor.execute { biometric.cancelAny() } }
    override fun handleOnDestroy() { if (!executor.isShutdown) executor.execute { biometric.cancelAny() }; executor.shutdown() }
}
