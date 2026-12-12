package org.fathom.trial

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.Lifecycle
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Android's signer interface for the page (spec 01 §2, 14 §4; docs/m5-nip55.md): intents for the first approval, the content provider for background calls. The rules are in [Nip55Engine]; this is the phone.
 * Device behaviour here is owed to the Pixel trial: the JVM tests stop at [SignerHost].
 *
 * It keeps its own result launcher instead of Capacitor's activity results: Capacitor saves a started call's options (here a template or a plaintext) in the activity's saved instance state, which would take them out of memory. Nothing here is saved anywhere (test/no-plaintext-at-rest.test.ts is the rule; SignerManifestTest checks this file).
 */
@CapacitorPlugin(name = "FathomSigner")
class FathomSignerPlugin : Plugin() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var workers: ExecutorService
    private lateinit var launcher: ActivityResultLauncher<Intent>
    private lateinit var engine: Nip55Engine

    override fun load() {
        workers = Executors.newCachedThreadPool()
        engine = Nip55Engine(Host(), SignerPins.forBuild(BuildConfig.DEBUG, BuildConfig.FATHOM_DEBUG_SIGNER))
        launcher = bridge.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val data = result.data
            val fate = engine.onIntentResult(IntentResult(
                ok = result.resultCode == Activity.RESULT_OK,
                hasData = data != null,
                id = data?.getStringExtra("id"),
                rejected = data != null && (data.getBooleanExtra("rejected", false) || data.getStringExtra("rejected") == "true"),
                result = data?.getStringExtra("result") ?: data?.getStringExtra("signature"),
                event = data?.getStringExtra("event"),
                signerPackage = data?.getStringExtra("package"),
            ))
            note("result ${result.resultCode} $fate")
        }
    }

    override fun handleOnResume() { engine.cameBack() }

    override fun handleOnDestroy() {
        engine.reset()
        workers.shutdown()
    }

    /** Only the bundled page, as the other plugins check it. */
    private fun guarded(call: PluginCall, work: () -> Unit) {
        bridge.executeOnMainThread {
            if (!ScreenRules.bundledOrigin(bridge.webView.url)) call.reject("Signer unavailable", Nip55Codes.UNAVAILABLE)
            else work()
        }
    }

    @PluginMethod fun status(call: PluginCall) = guarded(call) {
        val state = when (engine.status()) { SignerTrust.OK -> "ok"; SignerTrust.ABSENT -> "absent"; SignerTrust.UNTRUSTED -> "untrusted" }
        call.resolve(JSObject().put("state", state))
    }

    @PluginMethod fun request(call: PluginCall) = guarded(call) {
        val d = call.data
        val request = SignerRequest.from(d.opt("id"), d.opt("method"), d.opt("payload"), d.opt("peer"), d.opt("currentUser"), d.opt("permissions"), d.opt("asked"))
        if (request == null) { call.reject("Invalid input", Nip55Codes.INVALID); return@guarded }
        engine.request(request) { outcome ->
            when (outcome) {
                is SignerOutcome.Answered -> {
                    note("${request.method} answered by ${outcome.via}")
                    call.resolve(JSObject().put("via", outcome.via).apply {
                        outcome.result?.let { put("result", it) }
                        outcome.event?.let { put("event", it) }
                    })
                }
                is SignerOutcome.Failed -> {
                    note("${request.method} ${outcome.code}")
                    call.reject(outcome.message, outcome.code)
                }
            }
        }
    }

    @PluginMethod fun cancel(call: PluginCall) = guarded(call) {
        call.data.opt("id").let { if (it is String) engine.cancel(it) }
        call.resolve()
    }

    @PluginMethod fun reset(call: PluginCall) = guarded(call) {
        engine.reset()
        call.resolve()
    }

    /** Debug builds only: a method name and how it went, for the trial's count of interruptions. Never a payload. */
    private fun note(line: String) { if (BuildConfig.DEBUG) Log.i(TAG, line) }

    private inner class Host : SignerHost {
        private val packages: PackageManager get() = context.packageManager

        override fun signersOf(pkg: String): List<String>? = try {
            val signatures = if (Build.VERSION.SDK_INT >= 28) {
                packages.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo?.apkContentsSigners
            } else {
                @Suppress("DEPRECATION")
                packages.getPackageInfo(pkg, PackageManager.GET_SIGNATURES).signatures
            }
            signatures.orEmpty().map { SignerPins.digestOf(it.toByteArray()) }
        } catch (e: PackageManager.NameNotFoundException) { null }

        override fun providerOwner(authority: String): String? = packages.resolveContentProvider(authority, 0)?.packageName

        override fun query(pkg: String, request: SignerRequest, done: (ProviderAnswer) -> Unit) {
            val uri = Uri.parse("content://${Nip55Outgoing.authority(pkg, request.method)}")
            val resolver = context.contentResolver
            workers.execute {
                val answer = try {
                    resolver.query(uri, Nip55Outgoing.projection(request), null, null, null)?.use { cursor ->
                        if (!cursor.moveToFirst()) return@use ProviderAnswer.Deferred
                        fun column(name: String): String? = cursor.getColumnIndex(name).takeIf { it >= 0 }?.let { cursor.getString(it) }?.ifEmpty { null }
                        if (cursor.getColumnIndex("rejected") >= 0) ProviderAnswer.Rejected
                        else ProviderAnswer.Answered(column("result") ?: column("signature"), column("event"))
                    } ?: ProviderAnswer.Deferred
                } catch (e: Exception) { ProviderAnswer.Failed }
                main.post { done(answer) }
            }
        }

        override fun visible(): Boolean = activity?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) == true

        override fun startIntent(pkg: String, request: SignerRequest) {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(Nip55Outgoing.data(request))).setPackage(pkg)
            for ((name, value) in Nip55Outgoing.extras(request)) intent.putExtra(name, value)
            note("${request.method} opens the signer")
            launcher.launch(intent)
        }

        override fun after(ms: Long, work: () -> Unit): () -> Unit {
            val run = Runnable(work)
            main.postDelayed(run, ms)
            return { main.removeCallbacks(run) }
        }

        override fun now(): Long = SystemClock.elapsedRealtime()
    }

    private companion object {
        const val TAG = "FathomNip55"
    }
}
