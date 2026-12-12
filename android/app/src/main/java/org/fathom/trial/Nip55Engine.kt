package org.fathom.trial

/**
 * The native half of Fathom's NIP-55 client (spec 01 §2, 14 §4; docs/m5-nip55.md), kept apart from Android so every rule runs in plain JVM tests (Nip55EngineTest). FathomSignerPlugin gives it the phone through [SignerHost].
 * It decides who is trusted, tries the content provider before the screen, keeps one intent out at a time, and drops a call at 5 minutes. It stores nothing.
 * Confined to one thread: the plugin posts every call here to the main thread.
 */

/** The reasons a call fails with: the app's four names (14 §3), and two that the page's adapter (platform/android/nip55.ts) turns into them. */
object Nip55Codes {
    const val UNAVAILABLE = "SignerUnavailable"
    const val TIMEOUT = "TimeoutError"
    const val ABORT = "AbortError"
    const val REJECTED = "SignerRejected"
    /** No answer, and nothing was refused: the provider gave none and no screen could be shown, or the person backed out of the screen. The work waits for a tap. */
    const val DEFERRED = "SignerDeferred"
    /** Fathom asked for something the plugin will not carry. */
    const val INVALID = "InvalidInput"
}

enum class SignerTrust { OK, ABSENT, UNTRUSTED }

/**
 * Which signer Fathom trusts, by package name and signing certificate (spec 01 §2). The published digest is My Signet's `android/RELEASE_SIGNING.md`, "Canonical release cert".
 * My Signet's debug build has its own package name and the SDK's debug key, so it is trusted only by a debug build of Fathom told so at build time (`-PfathomDebugSigner=<package>:<sha256>`, android/app/build.gradle). A release build's setting is empty whatever the build was given, and this refuses it anyway.
 */
object SignerPins {
    const val PACKAGE = "app.mysignet"
    const val RELEASE_CERT_SHA256 = "7f9994a0cfc6057a3d98aa5e44c4bddbb053cff3c9c311fd4391886422ca3730"
    private val DEBUG_SIGNER = Regex("^([a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+):([0-9a-f]{64})$")

    fun forBuild(debuggable: Boolean, debugSigner: String): Map<String, String> {
        val pins = linkedMapOf(PACKAGE to RELEASE_CERT_SHA256)
        if (!debuggable) return pins
        val match = DEBUG_SIGNER.matchEntire(debugSigner) ?: return pins
        // The release package's pin never moves, even in a debug build.
        pins.putIfAbsent(match.groupValues[1], match.groupValues[2])
        return pins
    }

    /**
     * Exactly one signer, with exactly the pinned digest. A package signed by several keys is refused even when one of them matches, because the pin says which key publishes this app and nothing else. A rotated key is refused until the pin moves with it.
     * `signers`: the package's certificate digests, or null when it isn't installed. Returns the package to use, when one is trusted.
     */
    fun judge(pins: Map<String, String>, signers: (String) -> List<String>?): Pair<SignerTrust, String?> {
        var seen = false
        for ((pkg, pin) in pins) {
            val digests = signers(pkg) ?: continue
            seen = true
            if (digests.size == 1 && digests[0].lowercase() == pin) return SignerTrust.OK to pkg
        }
        return (if (seen) SignerTrust.UNTRUSTED else SignerTrust.ABSENT) to null
    }

    /** A certificate's digest as `apksigner --print-certs` prints it and RELEASE_SIGNING.md publishes it: lowercase SHA-256 of its DER bytes. */
    fun digestOf(certificate: ByteArray): String =
        java.security.MessageDigest.getInstance("SHA-256").digest(certificate).joinToString("") { "%02x".format(it) }
}

/** One call. Only NIP-55's fields: a statement's `pop` extra waits for My Signet (02 §7, 17 S20). `asked`: a person asked for this, so it may show My Signet's screen. Without it, the provider or nothing (the owner's ruling, 01 §2). */
data class SignerRequest(
    val id: String,
    val method: String,
    val payload: String?,
    val peer: String?,
    val currentUser: String?,
    val permissions: String?,
    val asked: Boolean,
) {
    companion object {
        private val ID = Regex("^[0-9a-f]{1,64}$")
        private val KEY = Regex("^[0-9a-f]{64}$")
        /** My Signet's own limit (`MAX_PAYLOAD`, src/lib/nip55.ts): a larger payload would only come back refused. */
        const val MAX_PAYLOAD = 256 * 1024
        private const val MAX_PERMISSIONS = 4096

        /** The request, or null for anything that isn't exactly one well-formed call. Any field of another type is refused, never coerced. */
        fun from(id: Any?, method: Any?, payload: Any?, peer: Any?, currentUser: Any?, permissions: Any?, asked: Any?): SignerRequest? {
            fun text(value: Any?): Pair<Boolean, String?> = when (value) {
                null, org.json.JSONObject.NULL -> true to null
                is String -> true to value
                else -> false to null
            }
            val (idOk, idText) = text(id); val (methodOk, methodText) = text(method); val (payloadOk, payloadText) = text(payload)
            val (peerOk, peerText) = text(peer); val (userOk, userText) = text(currentUser); val (permsOk, permsText) = text(permissions)
            if (!idOk || !methodOk || !payloadOk || !peerOk || !userOk || !permsOk) return null
            val mayShow = when (asked) { null, org.json.JSONObject.NULL -> false; is Boolean -> asked; else -> return null }
            if (idText == null || !ID.matches(idText)) return null
            if (payloadText != null && payloadText.length > MAX_PAYLOAD) return null
            when (methodText) {
                // Asked for by a person, it is the first approval, with the list. Otherwise it is the silent question on connecting a stored link: who is there, with or without the key hoped for.
                "get_public_key" -> if (payloadText != null || peerText != null) return null
                    else if (mayShow) { if (userText != null || permsText == null || permsText.length > MAX_PERMISSIONS) return null }
                    else if (permsText != null || (userText != null && !KEY.matches(userText))) return null
                "sign_event" -> if (payloadText.isNullOrEmpty() || peerText != null || userText == null || !KEY.matches(userText) || permsText != null) return null
                "nip44_encrypt", "nip44_decrypt" -> if (payloadText.isNullOrEmpty() || peerText == null || !KEY.matches(peerText) || userText == null || !KEY.matches(userText) || permsText != null) return null
                else -> return null
            }
            return SignerRequest(idText, methodText, payloadText, peerText, userText, permsText, mayShow)
        }
    }
}

/** NIP-55 on the wire as My Signet reads it (its `Nip55Wire.kt`, main 49e30cc), reduced to plain values. */
object Nip55Outgoing {
    const val SCHEME = "nostrsigner"

    /** The intent's data. Always percent-encoded, as `Uri.encode` does and as My Signet decodes it: a raw `%` in a template could otherwise read as an escape, and `#` or `?` would cut the payload off. */
    fun data(request: SignerRequest): String = "$SCHEME:${encode(request.payload ?: "")}"

    fun encode(text: String): String {
        val out = StringBuilder(text.length)
        for (byte in text.toByteArray(Charsets.UTF_8)) {
            val c = byte.toInt() and 0xff
            if (c < 0x80 && (c.toChar().isLetterOrDigit() || c.toChar() in "_-!.~'()*")) out.append(c.toChar())
            else out.append('%').append("0123456789ABCDEF"[c shr 4]).append("0123456789ABCDEF"[c and 15])
        }
        return out.toString()
    }

    /** The intent's extras: exactly these names, and only those a call has. */
    fun extras(request: SignerRequest): Map<String, String> = buildMap {
        put("type", request.method)
        put("id", request.id)
        request.currentUser?.let { put("current_user", it) }
        request.peer?.let { put("pubkey", it) }
        request.permissions?.let { put("permissions", it) }
    }

    /** `<package>.<METHOD>`, one provider authority per method. */
    fun authority(pkg: String, method: String): String = "$pkg.${method.uppercase()}"

    /** The provider's projection: payload, the other party, the person, in that order (My Signet's `fromProvider`, as Amber lays it out). */
    fun projection(request: SignerRequest): Array<String> = arrayOf(request.payload ?: "", request.peer ?: "", request.currentUser ?: "")
}

sealed interface ProviderAnswer {
    /** Empty columns are null. */
    data class Answered(val result: String?, val event: String?) : ProviderAnswer
    /** A `rejected` row: refused for good. */
    data object Rejected : ProviderAnswer
    /** A null cursor, which NIP-55 defines as "ask by intent". */
    data object Deferred : ProviderAnswer
    /** The provider threw, or its process went away. */
    data object Failed : ProviderAnswer
}

/** An activity result, as plain values. `hasData`: a result intent came back at all (a signer killed under the call sends none). */
data class IntentResult(val ok: Boolean, val hasData: Boolean, val id: String?, val rejected: Boolean, val result: String?, val event: String?, val signerPackage: String?)

enum class ResultFate { DELIVERED, DROPPED }

sealed interface SignerOutcome {
    data class Answered(val result: String?, val event: String?, val via: String) : SignerOutcome
    data class Failed(val code: String, val message: String) : SignerOutcome
}

/** What the engine needs of the phone. */
interface SignerHost {
    /** The package's signing certificate digests, or null when it isn't installed. */
    fun signersOf(pkg: String): List<String>?
    /** The package that holds a provider authority, or null. */
    fun providerOwner(authority: String): String?
    /** Runs off this thread and calls back on it. */
    fun query(pkg: String, request: SignerRequest, done: (ProviderAnswer) -> Unit)
    /** Whether Fathom's window is up, so a screen may be put over it. */
    fun visible(): Boolean
    /** Throws when it can't be started. */
    fun startIntent(pkg: String, request: SignerRequest)
    /** Returns what stops the timer. */
    fun after(ms: Long, work: () -> Unit): () -> Unit
    /** A clock that keeps counting while the phone sleeps: a timer may not. */
    fun now(): Long
}

class Nip55Engine(private val host: SignerHost, private val pins: Map<String, String>) {
    private class Call(val request: SignerRequest, val pkg: String, val deadline: Long, val done: (SignerOutcome) -> Unit) {
        val stops = mutableListOf<() -> Unit>()
    }

    private val calls = LinkedHashMap<String, Call>()
    private val waiting = ArrayDeque<Call>()
    private var inFlight: Call? = null
    /** Intents whose call ended before their screen did. Each still reports once, and a cancel with no result intent names no call, so it is theirs before it is the call now out. */
    private var endedWithScreenUp = 0

    private fun judged() = SignerPins.judge(pins) { host.signersOf(it) }

    fun status(): SignerTrust = judged().first

    /** Bound to answer `done` exactly once, within the 5-minute drop. */
    fun request(request: SignerRequest, done: (SignerOutcome) -> Unit) {
        if (calls.containsKey(request.id)) { done(SignerOutcome.Failed(Nip55Codes.INVALID, "a call with that id is out")); return }
        val (trust, pkg) = judged()
        if (trust != SignerTrust.OK || pkg == null) {
            done(SignerOutcome.Failed(Nip55Codes.UNAVAILABLE, if (trust == SignerTrust.UNTRUSTED) "the signer's certificate is not the published one" else "no signer on this phone"))
            return
        }
        val call = Call(request, pkg, host.now() + DROP_MS, done)
        calls[request.id] = call
        call.stops += host.after(DROP_MS) { finish(call, droppedAtFive()) }
        // The first approval is the person's: only the screen can give it, and it is where the list of permissions is shown.
        if (request.method == "get_public_key" && request.asked) enqueue(call) else askProvider(call)
    }

    fun cancel(id: String) {
        calls[id]?.let { finish(it, SignerOutcome.Failed(Nip55Codes.ABORT, "the request was dropped")) }
    }

    /** Whatever an earlier page left waiting goes, so a new page's calls don't queue behind ones nobody is waiting for. */
    fun reset() {
        waiting.clear()
        for (call in calls.values.toList()) finish(call, SignerOutcome.Failed(Nip55Codes.ABORT, "the page that asked is gone"))
    }

    /** A timer may have slept through the 5 minutes with the phone. Called when the app comes back, and whenever the queue moves. */
    fun expireOverdue() {
        val now = host.now()
        for (call in calls.values.toList()) if (now >= call.deadline) finish(call, droppedAtFive())
    }

    /** Fathom is on screen again. An activity result arrives before onResume, so no earlier screen has anything left to report. */
    fun cameBack() {
        expireOverdue()
        // Expiring a call also counts its old screen when the timeout slept until this resume.
        endedWithScreenUp = 0
    }

    private fun droppedAtFive() = SignerOutcome.Failed(Nip55Codes.TIMEOUT, "the signer did not answer within 5 minutes")

    private fun askProvider(call: Call) {
        val authority = Nip55Outgoing.authority(call.pkg, call.request.method)
        if (host.providerOwner(authority) != call.pkg) {
            finish(call, SignerOutcome.Failed(Nip55Codes.UNAVAILABLE, "the signer's provider is held by another app"))
            return
        }
        var answered = false
        val ceiling = host.after(PROVIDER_CEILING_MS) {
            if (!answered && calls[call.request.id] === call) { answered = true; noSilentAnswer(call) }
        }
        call.stops += ceiling
        host.query(call.pkg, call.request) { answer ->
            if (!answered && calls[call.request.id] === call) {
                answered = true
                ceiling()
                if (host.now() >= call.deadline) { finish(call, droppedAtFive()); return@query }
                when (answer) {
                    is ProviderAnswer.Answered ->
                        if (answer.result == null && answer.event == null) finish(call, SignerOutcome.Failed(Nip55Codes.REJECTED, "the signer returned nothing"))
                        else finish(call, SignerOutcome.Answered(answer.result, answer.event, "provider"))
                    ProviderAnswer.Rejected -> finish(call, SignerOutcome.Failed(Nip55Codes.REJECTED, "the signer refused"))
                    ProviderAnswer.Deferred, ProviderAnswer.Failed -> noSilentAnswer(call)
                }
            }
        }
    }

    /** The provider didn't answer, however that went. The screen only if a person asked for this call and the phone is showing Fathom: a job nobody asked for never switches the phone, and a hidden app never pulls it over. */
    private fun noSilentAnswer(call: Call) {
        if (call.request.asked && host.visible()) enqueue(call) else finish(call, SignerOutcome.Failed(Nip55Codes.DEFERRED, "the signer does not answer without asking"))
    }

    private fun enqueue(call: Call) {
        waiting.addLast(call)
        pump()
    }

    /** One intent out at a time: My Signet's activity starts over on a new intent, and results are only trusted against the call that is out. The next call's turn comes when the one before ends, however it ended. */
    private fun pump() {
        expireOverdue()
        while (inFlight == null) {
            val call = waiting.removeFirstOrNull() ?: return
            // It may have waited minutes: what was installed then may not be now.
            val (trust, pkg) = judged()
            if (trust != SignerTrust.OK || pkg != call.pkg) { finish(call, SignerOutcome.Failed(Nip55Codes.UNAVAILABLE, "the trusted signer is gone")); continue }
            if (!host.visible()) { finish(call, SignerOutcome.Failed(Nip55Codes.DEFERRED, "Fathom is not on the screen")); continue }
            inFlight = call
            try {
                host.startIntent(call.pkg, call.request)
            } catch (e: Exception) {
                inFlight = null
                finish(call, SignerOutcome.Failed(Nip55Codes.UNAVAILABLE, "the signer could not be started"))
            }
        }
    }

    /**
     * An activity result. It goes to the call that is out only when its `id` says so. One with no call behind it is dropped, and the caller's only report is the fate: the page that asked died with the process, or gave up at the drop, and asks again (a lost signature is asked for again, 03 §3, and nothing was published on it).
     * A cancel with no refusal means the person backed out, or the signer's process went away under the call: nobody refused, so it waits for another tap and is never shown again by itself.
     * An answer past the 5-minute drop settles nothing, even when the timer slept with the phone: an activity result comes back before onResume, so nothing else has run the drop yet.
     * A result naming no call, with an earlier intent still to report, is that intent's: a late cancel doesn't end the call now out. If that earlier intent was never going to report, the call's own cancel is taken for it and the call ends at its own 5-minute drop.
     */
    fun onIntentResult(result: IntentResult): ResultFate {
        val call = inFlight ?: return staleResult()
        if (host.now() >= call.deadline) { finish(call, droppedAtFive()); return staleResult() }
        if (if (result.id != null) result.id != call.request.id else endedWithScreenUp > 0) return staleResult()
        val outcome: SignerOutcome = when {
            !result.ok && result.rejected -> SignerOutcome.Failed(Nip55Codes.REJECTED, "the signer refused")
            !result.ok -> SignerOutcome.Failed(Nip55Codes.DEFERRED, "the signer's screen ended with no answer")
            // My Signet echoes the id on every result. An answer that can't be tied to this call is not used for it.
            result.id == null -> SignerOutcome.Failed(Nip55Codes.UNAVAILABLE, "the answer named no request")
            result.signerPackage != call.pkg -> SignerOutcome.Failed(Nip55Codes.REJECTED, "the answer named another signer")
            result.result.isNullOrEmpty() && result.event.isNullOrEmpty() -> SignerOutcome.Failed(Nip55Codes.REJECTED, "the signer returned nothing")
            else -> SignerOutcome.Answered(result.result?.ifEmpty { null }, result.event?.ifEmpty { null }, "intent")
        }
        finish(call, outcome, reported = true)
        return ResultFate.DELIVERED
    }

    private fun staleResult(): ResultFate {
        if (endedWithScreenUp > 0) endedWithScreenUp--
        return ResultFate.DROPPED
    }

    private fun finish(call: Call, outcome: SignerOutcome, reported: Boolean = false) {
        if (calls[call.request.id] !== call) return
        calls.remove(call.request.id)
        for (stop in call.stops) stop()
        waiting.remove(call)
        val wasOut = inFlight === call
        if (wasOut) {
            inFlight = null
            if (!reported) endedWithScreenUp++
        }
        call.done(outcome)
        if (wasOut) pump()
    }

    companion object {
        /** No request waits longer (14 §3). My Signet's own activity gives up at the same mark. */
        const val DROP_MS = 5 * 60_000L
        /** My Signet's provider answers or defers within 15 s. Past this it is stuck, and the call moves on. */
        const val PROVIDER_CEILING_MS = 20_000L
    }
}
